"use strict";
/**
 * 报销系统 API。流程：
 *   员工提交报销（类别/金额/日期/事由/发票图片）→ 审批人（固定职位，暂时只有管理员）通过或驳回
 *   → 月底在「统计」里按人看已通过的金额 → 确认「已报销」（标记为已报销）
 *   → 再问要不要删除这批记录和发票图片（删了不占空间；保留的以后也能在「结清记录」里删）。
 *   结清记录本身也能删（连同还保留着的记录和图片）。
 *   另有一个「导出明细」（一个 Excel，发票图片直接嵌在表格里），跟报销流程不绑定。
 * 发票跟跟单系统一样选完就逐张上传（POST /upload），提交报销时只带文件 id。
 *
 * 多公司（惠锦制衣 + 宝坻分部，见 companies.js）：下面说的一切都只在「当前公司」（req.company，authRequired 里判定）里算——
 * 报销单、审批、待批数、统计、导出、结清记录、通知都按公司分开；别的公司的单子、结清记录一律当作不存在（404）。
 *
 * 谁能做什么（都是在当前公司里）：
 *   - 所有员工：提交报销；看、改、删自己没通过的单（已通过/已报销的不能再改/删，免得统计对不上）
 *   - 审批人（每个公司一个，管理员任命）：审批所有人的单、确认已报销、删除报销记录；自己提交的直接算通过
 *   - 管理员 + 这个公司的主管（跟单系统岗位模板是"主管权限"的，比如业务主管/技术主管）：能看审批页和月底统计
 *     （包括别人的单和发票）、能导出明细，但不能审批、不能确认已报销——只读。
 *     在某个公司是「只查看」身份的人（管理员在员工管理里设，见 companies.js）在那个公司也一样只读。
 *     这个公司还没任命审批人时管理员暂时兼任，任命之后管理员和主管就只剩「看」。任命入口在「我的 → 审批人」。
 *   审批/统计相关的接口对其他人一律 403，前端也根本不显示这些入口。
 *   - 员工管理在 staff.js（管理员 + 审批人，审批人只管本公司）。
 *   - 改密码：谁都能改自己的（要输对原密码），在「我的 → 修改密码」；密码忘了目前没有找回入口，只能让管理员/审批人知会一声。
 *
 * "看到的必须就是现在的"：审批和确认已报销时，前端带上页面上每张单的版本号（updated_at），
 * 单子在这期间被改过就拒绝，让人刷新后再看——钱的事不能出现看到 10 块、结果批了 1000 块。
 * 报销单上的 approver_id/approver_name 记的是实际审批的人（提交时为空）。
 * node:sqlite 是同步 API，handler 里抛的异常 express 会直接交给错误中间件（async 的 handler 自己 catch）。
 */
const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { db, tx, uid, users, filesOf, FILE_DIR, TMP_DIR } = require("./db");
const A = require("./auth");
const C = require("./companies");
const P = require("./push");
const { buildExport } = require("./export");

const router = express.Router();

const DAY = 86400000;
const MAX_FILES = 60;           // 一张报销单最多挂多少个发票文件
const bad = (msg, status) => Object.assign(new Error(msg), { status: status || 400 });
const money = (cents) => {
  const [i, d] = (Math.abs(cents) / 100).toFixed(2).split(".");
  return (cents < 0 ? "-" : "") + "¥" + i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + d;
};
const getClaim = (id) => db.prepare("SELECT * FROM claims WHERE id = ?").get(String(id || ""));
// 当前公司里这个人有权看的单；没有、看不到、或者是别的公司的，一律 404（不透露别人的单存不存在）
function visibleClaim(req, id) {
  const r = getClaim(id);
  if (!r || r.company_id !== req.company.id || !canView(req.user, r)) throw bad("报销单不存在或已删除", 404);
  return r;
}
const claimDir = (id) => path.join(FILE_DIR, id);
const inList = (arr) => arr.map(() => "?").join(",");
const idList = (v) => [...new Set((Array.isArray(v) ? v : []).map(String))].slice(0, 5000);
const versionOf = (r) => r.updated_at || r.created_at;
// 新版本号保证比旧的大（同一毫秒内连改两次也能区分）
const nextVersion = (r) => Math.max(Date.now(), versionOf(r) + 1);

/* ---------------- 权限（审批人、主管都按单子所属的公司算） ---------------- */
const OPEN = (r) => r.status === "pending" || r.status === "rejected";
const isOwner = (u, r) => r.user_id === u.id;
const canView = (u, r) => isOwner(u, r) || A.canViewApprovals(u, r.company_id);
const canEdit = (u, r) => isOwner(u, r) && OPEN(r);
const canDelete = (u, r) => (isOwner(u, r) && OPEN(r)) || A.isApprover(u, r.company_id);
const canDecide = (u, r) => A.isApprover(u, r.company_id) && r.status !== "settled";
const settleable = (r) => r.status === "approved";
const canSettle = (u, r) => settleable(r) && A.isApprover(u, r.company_id);
// 管理员不是审批人时点到了要操作的接口：告诉他这是只读，别以为是坏了
const notApproverMsg = (u) => (A.isAdmin(u) ? "你现在只能查看，审批和报销要由审批人来操作" : "只有审批人可以操作");
// 接口级权限：ok(user, 当前公司id) 不成立就 403，msg 可以是随人变的函数
const requireUser = (ok, msg) => (req, res, next) =>
  ok(req.user, req.company.id) ? next() : res.status(403).json({ error: typeof msg === "function" ? msg(req.user) : msg });
const approverRequired = requireUser(A.isApprover, notApproverMsg);
// 只看不改的接口（审批列表、统计、结清记录）：审批人、管理员、主管都放行
const approvalViewRequired = requireUser(A.canViewApprovals, "没有权限");
const adminRequired = requireUser(A.isAdmin, "只有管理员可以操作");
// 某个公司现在能审批的人（任命了就是那一个，没任命就是管理员们）
const approverIds = (cid) => C.membersOf(cid).filter((u) => A.isApprover(u, cid)).map((x) => x.id);

function claimPublic(r, u) {
  return {
    id: r.id, userId: r.user_id, userName: r.user_name,
    approverId: r.approver_id || "", approverName: r.approver_name || "",
    category: r.category, amount: r.amount_cents, spentOn: r.spent_on, reason: r.reason,
    status: r.status, rejectReason: r.reject_reason || "", createdAt: r.created_at, decidedAt: r.decided_at,
    settledAt: r.settled_at || null, version: versionOf(r),
    files: filesOf(r).map((f) => ({ id: f.id, name: f.name, type: f.type, size: f.size, url: A.signedFileUrl(r.id, f.id) })),
    can: { edit: canEdit(u, r), delete: canDelete(u, r), decide: canDecide(u, r) }
  };
}

/* ---------------- 通知（站内 + 系统推送） ----------------
 * 站内通知记在公司名下（通知列表按公司分开）。系统推送是在 App 外面弹的，分不出公司：
 * 收件人属于多个公司时标题前加公司简称（「宝坻分部 · 新的报销待审批」），只属于一个的跟以前一样；
 * 链接都带上公司（?v=approve&c=bd），点开先切到那个公司。 */
function notify(userIds, text, claimId, push, cid) {
  const ids = [...new Set(userIds.filter(Boolean))];
  const now = Date.now();
  for (const id of ids) {
    db.prepare("INSERT INTO notifications(id,user_id,company_id,claim_id,text,created_at) VALUES(?,?,?,?,?,?)")
      .run(uid(), id, cid, claimId || null, text, now);
  }
  const payload = Object.assign({ body: text }, push, { url: push.url + "&c=" + cid });
  const multi = ids.filter((id) => C.companiesOf(users.byId(id)).length > 1);
  P.sendToUsers(ids.filter((id) => !multi.includes(id)), payload);
  P.sendToUsers(multi, Object.assign({}, payload, { title: C.byId(cid).short + " · " + push.title }));
}

/* ---------------- 登录（带失败次数限制） ---------------- */
// 同一个手机号 15 分钟内错 8 次就锁；同一个 IP 放宽到 40 次（工厂里一堆人共用一个出口 IP）
const LOGIN_WINDOW = 15 * 60 * 1000, PHONE_LIMIT = 8, IP_LIMIT = 40;
const loginFails = new Map();
const isBlocked = (key, limit) => {
  const x = loginFails.get(key);
  return !!x && Date.now() - x.t <= LOGIN_WINDOW && x.n >= limit;
};
function noteFail(key) {
  const now = Date.now(), x = loginFails.get(key);
  if (!x || now - x.t > LOGIN_WINDOW) loginFails.set(key, { n: 1, t: now }); else x.n++;
  if (loginFails.size > 10000) for (const [k, v] of loginFails) if (now - v.t > LOGIN_WINDOW) loginFails.delete(k);
}
// 只有请求来自本机的反向代理（Caddy）时才信 X-Forwarded-For
function clientIp(req) {
  const remote = String(req.socket.remoteAddress || "");
  const fromProxy = /^(::ffff:)?127\./.test(remote) || remote === "::1";
  const fwd = fromProxy ? String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() : "";
  return fwd || remote;
}

router.post("/login", async (req, res, next) => {
  try {
    const phone = String((req.body || {}).phone || "").trim().slice(0, 32);
    const password = String((req.body || {}).password || "");
    const ip = clientIp(req);
    if (isBlocked("p:" + phone, PHONE_LIMIT) || isBlocked("ip:" + ip, IP_LIMIT)) {
      return res.status(429).json({ error: "密码错误次数太多，请 15 分钟后再试" });
    }
    const u = users.byPhone(phone);
    const ok = await A.verifyPassword(password, u && u.password_hash);
    if (!u || !ok) { noteFail("p:" + phone); noteFail("ip:" + ip); throw bad("手机号或密码不正确"); }
    loginFails.delete("p:" + phone);
    res.json({ token: A.signToken(u), user: A.userPublic(u, (C.resolve(u, "") || {}).id) });
  } catch (e) { next(e); }
});

// canView：看得到审批/统计两个入口（审批人 + 管理员 + 主管）；canAct：真能审批、确认已报销（只有审批人）。都是当前公司的。
// company 是服务端实际用的当前公司（前端跟着它走）；companies 是他所属的全部公司，各带待批数、未读数，
// 前端只在属于两个及以上公司时才显示切换入口，并在上面提醒另一个公司有事
router.get("/me", A.authRequired, (req, res) => {
  const u = req.user, cid = req.company.id;
  const companies = C.companiesOf(u).map((c) => ({
    id: c.id, short: c.short, name: c.name,
    toApprove: A.canViewApprovals(u, c.id) ? db.prepare("SELECT COUNT(*) c FROM claims WHERE company_id=? AND status='pending'").get(c.id).c : 0,
    unread: db.prepare("SELECT COUNT(*) c FROM notifications WHERE user_id=? AND company_id=? AND read_at IS NULL").get(u.id, c.id).c
  }));
  const cur = companies.find((c) => c.id === cid);
  const a = C.approver(cid);
  res.json({ user: A.userPublic(u, cid), company: { id: cid, short: req.company.short, name: req.company.name }, companies,
    counts: { toApprove: cur.toApprove, unread: cur.unread }, canView: A.canViewApprovals(u, cid), canAct: A.isApprover(u, cid),
    approver: a ? { id: a.id, name: a.name } : null });
});

/* ---------------- 改自己的密码 ---------------- */
// 本系统自己管账号了，不用再去跟单系统改；只能改自己的，不开放改别人的密码。
router.put("/me/password", A.authRequired, async (req, res, next) => {
  try {
    const oldPassword = String((req.body || {}).oldPassword || "");
    const newPassword = String((req.body || {}).newPassword || "");
    const ok = await A.verifyPassword(oldPassword, req.user.password_hash);
    if (!ok) throw bad("原密码不对");
    if (newPassword.length < 6) throw bad("新密码至少 6 位");
    users.setPassword(req.user.id, A.hashPassword(newPassword));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------------- 任命审批人（仅管理员） ---------------- */
// 每个公司一个审批人，任命的是当前公司的，候选名单只有这个公司的在职员工。userId 传空表示取消任命，回到「管理员暂时兼任」。
router.get("/approver", A.authRequired, adminRequired, (req, res) => {
  const a = C.approver(req.company.id);
  res.json({
    approver: a ? { id: a.id, name: a.name } : null,
    staff: C.membersOf(req.company.id).filter((u) => !C.isViewer(u, req.company.id))
      .map((u) => ({ id: u.id, name: u.name, roleLabel: A.roleLabel(u) }))
  });
});

router.put("/approver", A.authRequired, adminRequired, (req, res) => {
  const cid = req.company.id;
  const id = String((req.body || {}).userId || "").trim();
  let u = null;
  if (id) {
    u = users.byId(id);
    if (!u || u.deleted || !C.isMember(u, cid)) throw bad("这个员工不存在、已经离职了，或者不在本公司");
    if (C.isViewer(u, cid)) throw bad("他在本公司是「只查看」身份，不能当审批人");
  }
  const before = C.approver(cid);
  const beforeId = before ? before.id : "";
  if (beforeId === id) return res.json({ approver: u ? { id: u.id, name: u.name } : null });
  C.setApprover(cid, id);
  const whoNow = u ? u.name : req.user.name;
  if (u && u.id !== req.user.id) {
    notify([u.id], `${req.user.name} 任命你为报销审批人，以后由你审批和确认报销`, null,
      { title: "你成了报销审批人", url: "/?v=approve", tag: "bx-approver" }, cid);
  }
  if (before && beforeId !== req.user.id && beforeId !== id) {
    notify([beforeId], `报销审批人已改为 ${whoNow}，你不再负责审批`, null,
      { title: "审批权限有变动", url: "/?v=home", tag: "bx-approver" }, cid);
  }
  res.json({ approver: u ? { id: u.id, name: u.name } : null });
});

/* ---------------- 员工管理（管理员 + 审批人）：在 staff.js ---------------- */
router.use(require("./staff"));

/* ---------------- 发票上传 ----------------
 * 跟跟单系统一样只收图片：选完就逐张上传（前端已压到长边 2000px），表单里显示进度、失败可重试。
 * 文件先放在临时目录，uploads 表记着是谁传的；提交报销时按 id 认领，没人认领的一天后自动清掉。
 * HEIC 前端会先转成 JPEG，转不了就提示换格式，服务端不收。以前传过的 PDF 还留在老单子上，照样能看、能导出。 */
const MIME_EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" };
const FILE_ID_RE = /^[A-Za-z0-9_-]+\.[a-z]+$/;
const upload = multer({
  storage: multer.diskStorage({ destination: TMP_DIR, filename: (req, f, cb) => cb(null, uid() + MIME_EXT[f.mimetype]) }),
  limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 5 },
  fileFilter: (req, f, cb) => cb(null, !!MIME_EXT[f.mimetype])
});
// busboy 默认按 latin1 解析文件名，中文会变乱码；能按 UTF-8 还原就还原
const fixName = (s) => {
  s = String(s || "");
  const t = Buffer.from(s, "latin1").toString("utf8");
  return (/[\u0080-\u00ff]/.test(s) && !t.includes("\uFFFD") ? t : s).slice(0, 120);
};
// 不信浏览器报的类型：看文件头几个字节，确实是图片才收
function sniffOk(filePath, mime) {
  const b = Buffer.alloc(16);
  const fd = fs.openSync(filePath, "r");
  try { fs.readSync(fd, b, 0, 16, 0); } finally { fs.closeSync(fd); }
  const s = (a, z) => b.subarray(a, z).toString("latin1");
  switch (mime) {
    case "image/jpeg": return b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF;
    case "image/png": return b[0] === 0x89 && s(1, 4) === "PNG";
    case "image/gif": return s(0, 4) === "GIF8";
    case "image/webp": return s(0, 4) === "RIFF" && s(8, 12) === "WEBP";
    default: return false;
  }
}

// 每人最多攒这么多张没提交的照片（够填满两张单），防止有人一直传把盘塞满
const MAX_STAGED = 120;
function stagedRoom(req, res, next) {
  const n = db.prepare("SELECT COUNT(*) c FROM uploads WHERE user_id=?").get(req.user.id).c;
  next(n >= MAX_STAGED ? bad("传了太多还没提交的照片，请先提交或刷新页面后再传", 429) : undefined);
}
router.post("/upload", A.authRequired, stagedRoom, upload.single("file"), (req, res) => {
  const f = req.file;
  if (!f) throw bad("只支持 JPG / PNG / WebP / GIF 格式的图片");
  const name = fixName(f.originalname) || f.filename;
  if (!sniffOk(f.path, f.mimetype)) {
    fs.rmSync(f.path, { force: true });
    throw bad(`「${name}」不是有效的图片`);
  }
  db.prepare("INSERT INTO uploads(id,user_id,name,type,size,created_at) VALUES(?,?,?,?,?,?)")
    .run(f.filename, req.user.id, name, f.mimetype, f.size, Date.now());
  res.json({ id: f.filename, name, type: f.mimetype, size: f.size });
});

/* ---------------- 提交 / 修改 / 删除 ---------------- */
// ids：前端按显示顺序给的文件 id。报销单上原有的照留；新的必须是本人传上来、还没被认领的
function pickFiles(me, ids, old) {
  if (!Array.isArray(ids)) throw bad("缺少发票清单，请刷新后重试");
  ids = [...new Set(ids.map(String))];
  if (ids.length > MAX_FILES) throw bad(`一张报销单最多 ${MAX_FILES} 个文件`);
  const oldById = new Map(old.map((x) => [x.id, x]));
  const staged = [];
  const files = ids.map((id) => {
    if (oldById.has(id)) return oldById.get(id);
    const u = FILE_ID_RE.test(id) ? db.prepare("SELECT * FROM uploads WHERE id=? AND user_id=?").get(id, me.id) : null;
    if (!u || !fs.existsSync(path.join(TMP_DIR, id))) throw bad("有发票文件已失效，请删掉后重新添加");
    staged.push(u.id);
    return { id: u.id, name: u.name, type: u.type, size: u.size };
  });
  return { files, staged };
}
// 把认领的文件从临时目录挪进报销单目录（同一块盘，rename 是原子的），再在一个事务里写单子、删 uploads 记录。
// 挪文件或写库任何一步失败，就把文件挪回临时目录（新单子的空目录也删掉），用户原样重新提交就行
function saveWithStaged(claimId, staged, isNew, write) {
  try {
    if (staged.length) {
      fs.mkdirSync(claimDir(claimId), { recursive: true });
      for (const id of staged) fs.renameSync(path.join(TMP_DIR, id), path.join(claimDir(claimId), id));
    }
    tx(() => {
      write();
      if (staged.length) db.prepare(`DELETE FROM uploads WHERE id IN (${inList(staged)})`).run(...staged);
    });
  } catch (e) {
    for (const id of staged) try { fs.renameSync(path.join(claimDir(claimId), id), path.join(TMP_DIR, id)); } catch (err) { }
    if (isNew) fs.rmSync(claimDir(claimId), { recursive: true, force: true });
    throw e;
  }
}
// 严格的日期：真实存在的日子（没有 2 月 30 日），2000 年以后，不能是未来（留两天时区余量）
function validYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  const t = Date.UTC(y, mo - 1, d), dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return false;
  return y >= 2000 && t <= Date.now() + 2 * DAY;
}

function parseClaimBody(req) {
  const b = req.body || {};
  const category = String(b.category || "").trim().slice(0, 20);
  if (!category) throw bad("请选择类别");
  const amount = String(b.amount || "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(amount)) throw bad("金额格式不对（最多两位小数）");
  const cents = Math.round(Number(amount) * 100);
  if (cents <= 0) throw bad("金额要大于 0");
  if (cents > 10000000000) throw bad("金额太大了，请检查");
  const spentOn = String(b.spentOn || "");
  if (!validYmd(spentOn)) throw bad("日期不对，请重新选择");
  const reason = String(b.reason || "").trim().slice(0, 500);
  return { category, cents, spentOn, reason };
}

// 审批人自己提交的报销直接算通过（管理员自己垫付的费用），其他人的提交给这个公司的审批人
function notifySubmitted(me, f, claimId, cid, edited) {
  notify(approverIds(cid).filter((id) => id !== me.id),
    `${me.name} ${edited || "提交了"}报销：${f.category} ${money(f.cents)}，等待审批`, claimId,
    { title: "新的报销待审批", url: "/?v=approve", tag: "bx-" + claimId }, cid);
}

router.post("/claims", A.authRequired, (req, res) => {
  const me = req.user;
  const f = parseClaimBody(req);
  const { files, staged } = pickFiles(me, (req.body || {}).files || [], []);
  const id = uid();
  const cid = req.company.id;
  const self = A.isApprover(me, cid);
  const now = Date.now();
  saveWithStaged(id, staged, true, () => {
    db.prepare(`INSERT INTO claims(id,company_id,user_id,user_name,approver_id,approver_name,category,amount_cents,spent_on,reason,files,status,created_at,decided_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, cid, me.id, me.name, self ? me.id : "", self ? me.name : "", f.category, f.cents, f.spentOn, f.reason,
        JSON.stringify(files), self ? "approved" : "pending", now, self ? now : null, now);
  });
  if (!self) notifySubmitted(me, f, id, cid);
  res.json({ claim: claimPublic(getClaim(id), me) });
});

router.put("/claims/:id", A.authRequired, (req, res) => {
  const me = req.user;
  const r = getClaim(req.params.id);
  if (!r || !isOwner(me, r) || r.company_id !== req.company.id) throw bad("报销单不存在", 404);
  if (!canEdit(me, r)) throw bad("已通过或已报销的单子不能再修改");
  const f = parseClaimBody(req);
  // files 必须是完整清单：没带或格式不对就整个拒绝，不能当成"全部删掉"
  const old = filesOf(r);
  const { files, staged } = pickFiles(me, (req.body || {}).files, old);
  const self = A.isApprover(me, r.company_id);
  const v = nextVersion(r);
  saveWithStaged(r.id, staged, false, () => {
    db.prepare(`UPDATE claims SET approver_id=?, approver_name=?, category=?, amount_cents=?, spent_on=?, reason=?, files=?,
        status=?, reject_reason=NULL, decided_at=?, updated_at=? WHERE id=?`)
      .run(self ? me.id : "", self ? me.name : "", f.category, f.cents, f.spentOn, f.reason, JSON.stringify(files),
        self ? "approved" : "pending", self ? v : null, v, r.id);
  });
  // 数据库更新成功之后才删掉被移除的旧文件
  const keep = new Set(files.map((x) => x.id));
  for (const x of old) if (!keep.has(x.id)) try { fs.rmSync(path.join(claimDir(r.id), x.id), { force: true }); } catch (e) { }
  if (!self) notifySubmitted(me, f, r.id, r.company_id, r.status === "rejected" ? "修改后重新提交了" : "修改了");
  res.json({ claim: claimPublic(getClaim(r.id), me) });
});

function removeClaims(ids) {
  if (!ids.length) return;
  db.prepare(`DELETE FROM claims WHERE id IN (${inList(ids)})`).run(...ids);
  db.prepare(`DELETE FROM notifications WHERE claim_id IN (${inList(ids)})`).run(...ids);
}
// 删文件失败（比如文件被占用）不影响已经提交的数据库操作，留给以后手工清
const removeClaimFiles = (ids) => ids.forEach((id) => {
  try { fs.rmSync(claimDir(id), { recursive: true, force: true }); }
  catch (e) { console.error("[files] 删除失败", id, e.message); }
});

router.delete("/claims/:id", A.authRequired, (req, res) => {
  const r = visibleClaim(req, req.params.id);
  if (!canDelete(req.user, r)) throw bad("已通过或已报销的单子不能删除");
  tx(() => removeClaims([r.id]));
  removeClaimFiles([r.id]);
  res.json({ ok: true });
});

/* ---------------- 查询 ---------------- */
router.get("/claims/mine", A.authRequired, (req, res) => {
  const rows = db.prepare("SELECT * FROM claims WHERE user_id=? AND company_id=? ORDER BY spent_on DESC, created_at DESC")
    .all(req.user.id, req.company.id);
  res.json({ list: rows.map((r) => claimPublic(r, req.user)) });
});

// 审批页（审批人 + 管理员只读）：tab=pending 所有待审批的（先提交的在前）；tab=done 已处理的
router.get("/claims/approvals", A.authRequired, approvalViewRequired, (req, res) => {
  const pending = req.query.tab !== "done";
  const cid = req.company.id;
  const rows = pending
    ? db.prepare("SELECT * FROM claims WHERE company_id=? AND status='pending' ORDER BY created_at ASC").all(cid)
    : db.prepare("SELECT * FROM claims WHERE company_id=? AND status<>'pending' ORDER BY decided_at DESC LIMIT 200").all(cid);
  res.json({ list: rows.map((r) => claimPublic(r, req.user)) });
});

router.get("/claims/:id", A.authRequired, (req, res) => {
  const r = visibleClaim(req, req.params.id);
  res.json({ claim: claimPublic(r, req.user) });
});

/* ---------------- 审批（只有审批人能操作，管理员只能看） ---------------- */
const STALE_MSG = "这张单刚被修改过（金额或内容可能变了），请刷新后重新查看再审批";
// 通过或驳回：记下实际审批的人、换新版本号、通知报销人（自己的单不通知）。已经是这个状态就什么都不做，返回 false。
// 通过要核对版本号（审批人看到的必须就是现在的，钱不能批错）；驳回不用
function decide(me, r, status, opts) {
  const reason = (opts && opts.reason) || "";
  if (r.status === "settled") throw bad(status === "approved" ? "这张单已经报销了" : "这张单已经报销了，不能再驳回");
  if (!canDecide(me, r)) throw bad(notApproverMsg(me), 403);
  if (status === "approved" && Number(opts && opts.version) !== versionOf(r)) throw bad(STALE_MSG, 409);
  if (r.status === status) return false;
  const v = nextVersion(r);
  db.prepare("UPDATE claims SET status=?, approver_id=?, approver_name=?, reject_reason=?, decided_at=?, updated_at=? WHERE id=?")
    .run(status, me.id, me.name, reason || null, v, v, r.id);
  if (r.user_id !== me.id) {
    const ok = status === "approved";
    notify([r.user_id], `你的报销 ${r.category} ${money(r.amount_cents)} ${ok ? `已通过（${me.name}）` : `被驳回${reason ? "：" + reason : ""}`}`, r.id,
      { title: ok ? "报销已通过" : "报销被驳回", url: "/?v=home", tag: "bx-" + r.id }, r.company_id);
  }
  return true;
}

router.post("/claims/approve-batch", A.authRequired, approverRequired, (req, res) => {
  const items = Array.isArray((req.body || {}).items) ? req.body.items.slice(0, 1000) : [];
  let count = 0;
  const skipped = [];
  for (const it of items) {
    const r = getClaim(it && it.id);
    if (!r || r.status !== "pending" || r.company_id !== req.company.id) continue;
    try { if (decide(req.user, r, "approved", { version: it.version })) count++; }
    catch (e) { if (e.status !== 409) throw e; skipped.push(r.id); }
  }
  res.json({ count, skipped });
});

router.post("/claims/:id/approve", A.authRequired, (req, res) => {
  const r = visibleClaim(req, req.params.id);
  decide(req.user, r, "approved", { version: (req.body || {}).version });
  res.json({ claim: claimPublic(getClaim(r.id), req.user) });
});

router.post("/claims/:id/reject", A.authRequired, (req, res) => {
  const r = visibleClaim(req, req.params.id);
  decide(req.user, r, "rejected", { reason: String((req.body || {}).reason || "").trim().slice(0, 200) });
  res.json({ claim: claimPublic(getClaim(r.id), req.user) });
});

/* ---------------- 月底统计 / 导出 / 已报销（能看统计的人都能导出，确认报销只有审批人能做） ---------------- */
router.get("/stats", A.authRequired, approvalViewRequired, (req, res) => {
  const me = req.user;
  const q = req.query.month;
  const month = typeof q === "string" && /^\d{4}-\d{2}$/.test(q) ? q : "";
  const cid = req.company.id;
  const monthSql = month ? " AND substr(spent_on,1,7) = ?" : "";
  const monthArgs = month ? [cid, month] : [cid];

  const months = db.prepare("SELECT DISTINCT substr(spent_on,1,7) m FROM claims WHERE company_id=? AND status='approved' ORDER BY m DESC")
    .all(cid).map((x) => x.m);
  const rows = db.prepare(`SELECT * FROM claims WHERE company_id=? AND status='approved'${monthSql} ORDER BY spent_on ASC, created_at ASC`)
    .all(...monthArgs);
  const pend = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(amount_cents),0) s FROM claims WHERE company_id=? AND status='pending'${monthSql}`)
    .get(...monthArgs);

  const people = new Map(), cats = new Map();
  let total = 0;
  for (const r of rows) {
    total += r.amount_cents;
    if (!people.has(r.user_id)) people.set(r.user_id, { userId: r.user_id, userName: r.user_name, count: 0, amount: 0, cats: new Map(), claims: [] });
    const p = people.get(r.user_id);
    p.count++; p.amount += r.amount_cents;
    p.cats.set(r.category, (p.cats.get(r.category) || 0) + r.amount_cents);
    p.claims.push(claimPublic(r, me));
    cats.set(r.category, (cats.get(r.category) || 0) + r.amount_cents);
  }
  const catList = (m) => [...m.entries()].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount);
  res.json({
    month, months,
    total, count: rows.length,
    byCategory: catList(cats),
    people: [...people.values()].map((p) => Object.assign(p, { cats: catList(p.cats) })).sort((a, b) => b.amount - a.amount),
    pending: { count: pend.c, amount: pend.s }
  });
});

// 导出明细（能看统计的人都能导：审批人、管理员、主管、只查看的人）：一个 Excel 文件，发票图片直接嵌在表格里，不影响任何数据
router.post("/export", A.authRequired, approvalViewRequired, async (req, res, next) => {
  try {
    const ids = idList((req.body || {}).ids);
    if (!ids.length) throw bad("没有要导出的单子");
    const rows = db.prepare(`SELECT * FROM claims WHERE company_id=? AND id IN (${inList(ids)})`).all(req.company.id, ...ids).filter(settleable);
    if (!rows.length) throw bad("这些单子已经报销或还没通过审批");
    const out = await buildExport(rows, req.company.short);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="baoxiao.xlsx"; filename*=UTF-8''${encodeURIComponent(out.filename)}`);
    res.setHeader("Cache-Control", "no-store");
    res.send(out.buffer);
  } catch (e) { next(e); }
});

// 确认已报销：items 是统计页上显示的 [{id, version}]。逐笔核对：还在、已通过、版本没变，
// 任何一笔对不上就整批拒绝（让人刷新后重看），不能按过期的金额结账。
router.post("/settle", A.authRequired, approverRequired, (req, res) => {
  const me = req.user;
  const items = Array.isArray((req.body || {}).items) ? req.body.items.slice(0, 5000) : [];
  const ids = idList(items.map((it) => it && it.id));
  if (!ids.length) throw bad("没有选中要报销的单子");
  // 只认当前公司的单：别的公司的单在这里查不到，下面就按「对不上」整批拒绝
  const cid = req.company.id;
  const rows = db.prepare(`SELECT * FROM claims WHERE company_id=? AND id IN (${inList(ids)})`).all(cid, ...ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const it of items) {
    const r = byId.get(String(it && it.id));
    if (!r || !canSettle(me, r) || Number(it.version) !== versionOf(r)) {
      throw bad("有单子刚被修改、驳回或已被别人确认报销，请刷新后再确认", 409);
    }
  }
  const cents = rows.reduce((s, r) => s + r.amount_cents, 0);
  const byUser = new Map();
  for (const r of rows) {
    const p = byUser.get(r.user_id) || { name: r.user_name, count: 0, cents: 0 };
    p.count++; p.cents += r.amount_cents;
    byUser.set(r.user_id, p);
  }
  const sid = uid();
  const now = Date.now();
  tx(() => {
    for (const r of rows) {
      db.prepare("UPDATE claims SET status='settled', settled_at=?, settlement_id=?, updated_at=? WHERE id=?")
        .run(now, sid, nextVersion(r), r.id);
    }
    db.prepare("INSERT INTO settlements(id,company_id,settled_by,settled_by_name,payees,claim_count,amount_cents,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(sid, cid, me.id, me.name, [...byUser.values()].map((p) => p.name).join("、").slice(0, 1000), rows.length, cents, now);
  });
  for (const [userId, p] of byUser) {
    if (userId === me.id) continue;
    notify([userId], `你的 ${p.count} 笔报销共 ${money(p.cents)} 已报销（${me.name}）`, null,
      { title: "报销已到账", url: "/?v=home", tag: "bx-settle" }, cid);
  }
  res.json({ id: sid, count: rows.length, amount: cents, files: rows.reduce((s, r) => s + filesOf(r).length, 0) });
});

router.get("/settlements", A.authRequired, approvalViewRequired, (req, res) => {
  const rows = db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM claims c WHERE c.settlement_id = s.id) kept
    FROM settlements s WHERE s.company_id = ? ORDER BY s.created_at DESC LIMIT 30`).all(req.company.id);
  res.json({
    list: rows.map((r) => ({ id: r.id, by: r.settled_by_name, payees: r.payees, count: r.claim_count, amount: r.amount_cents,
      createdAt: r.created_at, kept: r.kept }))
  });
});

// 当前公司的结清记录；别的公司的当作不存在
function getSettlement(id, cid) {
  const s = db.prepare("SELECT * FROM settlements WHERE id = ? AND company_id = ?").get(String(id || ""), cid);
  if (!s) throw bad("结清记录不存在", 404);
  return s;
}
const keptIds = (s) => db.prepare("SELECT id FROM claims WHERE settlement_id=? AND status='settled'").all(s.id).map((r) => r.id);

// 删除一次报销里保留下来的记录和发票图片（结清记录那一行汇总仍然留着）
router.post("/settlements/:id/purge", A.authRequired, approverRequired, (req, res) => {
  const ids = keptIds(getSettlement(req.params.id, req.company.id));
  tx(() => removeClaims(ids));
  removeClaimFiles(ids);
  res.json({ count: ids.length });
});

// 删除结清记录这一行；这次报销还保留着的记录和发票图片一起删掉
router.delete("/settlements/:id", A.authRequired, approverRequired, (req, res) => {
  const s = getSettlement(req.params.id, req.company.id);
  const ids = keptIds(s);
  tx(() => {
    removeClaims(ids);
    db.prepare("DELETE FROM settlements WHERE id = ?").run(s.id);
  });
  removeClaimFiles(ids);
  res.json({ count: ids.length });
});

/* ---------------- 发票文件 ---------------- */
// 不走 authRequired：<img src> 带不上登录头，靠 claimPublic 里签发的限时签名鉴权
router.get("/files/:claimId/:fileId", (req, res) => {
  const { claimId, fileId } = req.params;
  if (!/^[A-Za-z0-9_-]+$/.test(claimId) || !/^[A-Za-z0-9_-]+\.[a-z]+$/.test(fileId)) throw bad("文件不存在", 404);
  if (!A.verifyFileSig(claimId, fileId, req.query.exp, req.query.sig)) throw bad("链接已过期，请刷新页面", 403);
  const abs = path.join(claimDir(claimId), fileId);
  if (!fs.existsSync(abs)) throw bad("文件不存在（可能已删除）", 404);
  res.setHeader("Cache-Control", "private, max-age=43200");
  res.setHeader("X-Content-Type-Options", "nosniff");
  // 图片直接打开时也放进沙箱，防止有人伪装成图片的内容在本站域名下执行
  if (!fileId.endsWith(".pdf")) res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self'");
  res.sendFile(abs);
});

/* ---------------- 通知 ---------------- */
// 通知按公司分开：只看当前公司的（另一个公司的未读数在 /me 的 companies 里，切换入口上提醒）
router.get("/notifications", A.authRequired, (req, res) => {
  const rows = db.prepare("SELECT * FROM notifications WHERE user_id=? AND company_id=? ORDER BY created_at DESC LIMIT 60")
    .all(req.user.id, req.company.id);
  res.json({ list: rows.map((n) => ({ id: n.id, text: n.text, claimId: n.claim_id, createdAt: n.created_at, read: !!n.read_at })) });
});
router.post("/notifications/read-all", A.authRequired, (req, res) => {
  db.prepare("UPDATE notifications SET read_at=? WHERE user_id=? AND company_id=? AND read_at IS NULL").run(Date.now(), req.user.id, req.company.id);
  res.json({ ok: true });
});
router.post("/notifications/:id/read", A.authRequired, (req, res) => {
  db.prepare("UPDATE notifications SET read_at=? WHERE id=? AND user_id=? AND read_at IS NULL").run(Date.now(), req.params.id, req.user.id);
  res.json({ ok: true });
});

/* ---------------- 系统推送订阅 ---------------- */
router.get("/push/public-key", A.authRequired, (req, res) => res.json({ key: P.publicKey() }));
router.post("/push/subscribe", A.authRequired, (req, res) => {
  if (!P.saveSubscription(req.user.id, (req.body || {}).subscription, req.headers["user-agent"])) throw bad("订阅信息不完整");
  res.json({ ok: true });
});
router.post("/push/unsubscribe", A.authRequired, (req, res) => {
  P.removeSubscription((req.body || {}).endpoint, req.user.id);
  res.json({ ok: true });
});

module.exports = router;
