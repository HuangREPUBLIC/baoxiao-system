"use strict";
/**
 * 报销系统 API。流程：
 *   员工提交报销（类别/金额/日期/事由/发票图片，选一个审批人）→ 审批人通过或驳回
 *   → 月底在「统计」里按人看已通过的金额 → 导出 Excel+发票 → 确认「已报销」后记录和图片一起删掉。
 *
 * 谁能做什么：
 *   - 自己的单：看、改、删（已通过的不能再改/删，免得统计对不上）
 *   - 审批人：审批指给自己的单；在「统计」里只看到自己审批通过的，并能结清
 *   - 管理员/主管（跟单系统里 admin 或 supervisor 模板的岗位）：统计看全员，能结清任何人的
 * node:sqlite 是同步 API，handler 里抛的异常 express 会直接交给错误中间件。
 */
const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { db, tx, uid, users, FILE_DIR, TMP_DIR } = require("./db");
const A = require("./auth");
const P = require("./push");
const { buildExport } = require("./export");

const router = express.Router();

const bad = (msg, status) => Object.assign(new Error(msg), { status: status || 400 });
const money = (cents) => {
  const [i, d] = (Math.abs(cents) / 100).toFixed(2).split(".");
  return (cents < 0 ? "-" : "") + "¥" + i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + d;
};
const filesOf = (r) => { try { return JSON.parse(r.files || "[]"); } catch (e) { return []; } };
const getClaim = (id) => db.prepare("SELECT * FROM claims WHERE id = ?").get(String(id || ""));
const claimDir = (id) => path.join(FILE_DIR, id);
const inList = (arr) => arr.map(() => "?").join(",");
const idList = (v) => [...new Set((Array.isArray(v) ? v : []).map(String))].slice(0, 5000);

/* ---------------- 权限 ---------------- */
const isOwner = (u, r) => r.user_id === u.id;
const canView = (u, r) => isOwner(u, r) || r.approver_id === u.id || A.isManager(u);
const canEdit = (u, r) => isOwner(u, r) && r.status !== "approved";
const canDelete = (u, r) => (isOwner(u, r) && r.status !== "approved") || A.isAdmin(u);
const canDecide = (u, r) => r.approver_id === u.id || A.isAdmin(u);
const canSettle = (u, r) => r.status === "approved" && (A.isManager(u) || r.approver_id === u.id);

function claimPublic(r, u) {
  return {
    id: r.id, userId: r.user_id, userName: r.user_name,
    approverId: r.approver_id, approverName: r.approver_name,
    category: r.category, amount: r.amount_cents, spentOn: r.spent_on, reason: r.reason,
    status: r.status, rejectReason: r.reject_reason || "", createdAt: r.created_at, decidedAt: r.decided_at,
    files: filesOf(r).map((f) => ({ id: f.id, name: f.name, type: f.type, size: f.size, url: A.signedFileUrl(r.id, f.id) })),
    can: { edit: canEdit(u, r), delete: canDelete(u, r), decide: canDecide(u, r) }
  };
}

/* ---------------- 通知（站内 + 系统推送） ---------------- */
function notify(userIds, text, claimId, push) {
  const ids = [...new Set(userIds.filter(Boolean))];
  const now = Date.now();
  for (const id of ids) {
    db.prepare("INSERT INTO notifications(id,user_id,claim_id,text,created_at) VALUES(?,?,?,?,?)")
      .run(uid(), id, claimId || null, text, now);
  }
  P.sendToUsers(ids, Object.assign({ body: text }, push));
}

/* ---------------- 登录 ---------------- */
router.post("/login", (req, res) => {
  const { phone, password } = req.body || {};
  const u = users.byPhone(phone);
  if (!u || !A.verifyPassword(password || "", u.password_hash)) throw bad("手机号或密码不正确");
  res.json({ token: A.signToken(u), user: A.userPublic(u) });
});

router.get("/me", A.authRequired, (req, res) => {
  const u = req.user;
  const toApprove = db.prepare("SELECT COUNT(*) c FROM claims WHERE approver_id=? AND status='pending'").get(u.id).c;
  const unread = db.prepare("SELECT COUNT(*) c FROM notifications WHERE user_id=? AND read_at IS NULL").get(u.id).c;
  // 「统计」入口：管理员/主管，或者当过审批人的人（他们要给自己批过的单结清）
  const everApprover = !!db.prepare("SELECT 1 x FROM claims WHERE approver_id=? LIMIT 1").get(u.id);
  res.json({ user: A.userPublic(u), counts: { toApprove, unread }, canStats: A.isManager(u) || everApprover });
});

// 审批人候选：跟单系统里所有在职员工，主管/管理员排前面。
// 自己只在自己是管理员/主管时出现（提交给自己 = 直接通过，老板自己垫付的费用用得上）。
router.get("/approvers", A.authRequired, (req, res) => {
  const me = req.user;
  const list = users.active()
    .filter((x) => x.id !== me.id || A.isManager(me))
    .map((x) => ({ id: x.id, name: x.name, roleLabel: A.userPublic(x).roleLabel, isManager: A.isManager(x), self: x.id === me.id }))
    .sort((a, b) => (b.isManager - a.isManager) || a.name.localeCompare(b.name, "zh"));
  const last = db.prepare("SELECT approver_id FROM claims WHERE user_id=? ORDER BY created_at DESC LIMIT 1").get(me.id);
  res.json({ list, lastApproverId: last ? last.approver_id : "" });
});

/* ---------------- 提交 / 修改 / 删除 ---------------- */
const MIME_EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif",
  "image/heic": ".heic", "image/heif": ".heif", "application/pdf": ".pdf" };
const upload = multer({
  storage: multer.diskStorage({ destination: TMP_DIR, filename: (req, f, cb) => cb(null, uid()) }),
  limits: { fileSize: 25 * 1024 * 1024, files: 60, fields: 30 },
  fileFilter: (req, f, cb) => cb(null, !!MIME_EXT[f.mimetype])
});
// 上传中途出错时把已经落到临时目录的文件清掉
function withUpload(handler) {
  return [upload.array("files", 60), (req, res, next) => {
    try { handler(req, res, next); }
    catch (e) { next(e); }
    finally { for (const f of req.files || []) fs.rm(f.path, { force: true }, () => { }); }
  }];
}
// busboy 默认按 latin1 解析文件名，中文会变乱码；能按 UTF-8 还原就还原
const fixName = (s) => {
  s = String(s || "");
  const t = Buffer.from(s, "latin1").toString("utf8");
  return (/[\u0080-\u00ff]/.test(s) && !t.includes("\uFFFD") ? t : s).slice(0, 120);
};
function storeFiles(claimId, files) {
  if (!files.length) return [];
  fs.mkdirSync(claimDir(claimId), { recursive: true });
  return files.map((f) => {
    const id = uid() + MIME_EXT[f.mimetype];
    fs.renameSync(f.path, path.join(claimDir(claimId), id));
    return { id, name: fixName(f.originalname), type: f.mimetype, size: f.size };
  });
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(spentOn) || isNaN(Date.parse(spentOn))) throw bad("请选择日期");
  const reason = String(b.reason || "").trim().slice(0, 500);
  const approver = users.byId(String(b.approverId || ""));
  if (!approver || approver.deleted) throw bad("请选择审批人");
  if (approver.id === req.user.id && !A.isManager(req.user)) throw bad("不能提交给自己审批");
  return { category, cents, spentOn, reason, approver };
}

router.post("/claims", A.authRequired, ...withUpload((req, res) => {
  const me = req.user;
  const f = parseClaimBody(req);
  const id = uid();
  const self = f.approver.id === me.id;          // 管理员/主管提交给自己：直接通过
  const now = Date.now();
  const files = storeFiles(id, req.files || []);
  db.prepare(`INSERT INTO claims(id,user_id,user_name,approver_id,approver_name,category,amount_cents,spent_on,reason,files,status,created_at,decided_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, me.id, me.name, f.approver.id, f.approver.name, f.category, f.cents, f.spentOn, f.reason,
      JSON.stringify(files), self ? "approved" : "pending", now, self ? now : null);
  if (!self) {
    notify([f.approver.id], `${me.name} 提交了报销：${f.category} ${money(f.cents)}，等你审批`, id,
      { title: "新的报销待审批", url: "/?v=approve", tag: "bx-" + id });
  }
  res.json({ claim: claimPublic(getClaim(id), me) });
}));

router.put("/claims/:id", A.authRequired, ...withUpload((req, res) => {
  const me = req.user;
  const r = getClaim(req.params.id);
  if (!r || !isOwner(me, r)) throw bad("报销单不存在", 404);
  if (!canEdit(me, r)) throw bad("已通过的报销不能再修改");
  const f = parseClaimBody(req);
  // keepFiles：前端保留下来的老图片 id；没保留的从磁盘删掉
  let keep;
  try { keep = new Set(JSON.parse(req.body.keepFiles || "[]")); } catch (e) { keep = new Set(); }
  const old = filesOf(r);
  const kept = old.filter((x) => keep.has(x.id));
  for (const x of old) if (!keep.has(x.id)) fs.rmSync(path.join(claimDir(r.id), x.id), { force: true });
  const files = kept.concat(storeFiles(r.id, req.files || []));
  const self = f.approver.id === me.id;
  const now = Date.now();
  db.prepare(`UPDATE claims SET approver_id=?, approver_name=?, category=?, amount_cents=?, spent_on=?, reason=?, files=?,
      status=?, reject_reason=NULL, decided_at=? WHERE id=?`)
    .run(f.approver.id, f.approver.name, f.category, f.cents, f.spentOn, f.reason, JSON.stringify(files),
      self ? "approved" : "pending", self ? now : null, r.id);
  if (!self) {
    notify([f.approver.id], `${me.name} ${r.status === "rejected" ? "修改后重新提交了" : "修改了"}报销：${f.category} ${money(f.cents)}`, r.id,
      { title: "报销待审批", url: "/?v=approve", tag: "bx-" + r.id });
  }
  res.json({ claim: claimPublic(getClaim(r.id), me) });
}));

function removeClaims(ids) {
  if (!ids.length) return;
  db.prepare(`DELETE FROM claims WHERE id IN (${inList(ids)})`).run(...ids);
  db.prepare(`DELETE FROM notifications WHERE claim_id IN (${inList(ids)})`).run(...ids);
}
const removeClaimFiles = (ids) => ids.forEach((id) => fs.rmSync(claimDir(id), { recursive: true, force: true }));

router.delete("/claims/:id", A.authRequired, (req, res) => {
  const r = getClaim(req.params.id);
  if (!r || !canView(req.user, r)) throw bad("报销单不存在", 404);
  if (!canDelete(req.user, r)) throw bad("已通过的报销不能删除");
  tx(() => removeClaims([r.id]));
  removeClaimFiles([r.id]);
  res.json({ ok: true });
});

/* ---------------- 查询 ---------------- */
router.get("/claims/mine", A.authRequired, (req, res) => {
  const rows = db.prepare("SELECT * FROM claims WHERE user_id=? ORDER BY spent_on DESC, created_at DESC").all(req.user.id);
  res.json({ list: rows.map((r) => claimPublic(r, req.user)) });
});

// 审批页：tab=pending 待我审批（先提交的在前）；tab=done 我处理过、还没结清的
router.get("/claims/approvals", A.authRequired, (req, res) => {
  const pending = req.query.tab !== "done";
  const rows = pending
    ? db.prepare("SELECT * FROM claims WHERE approver_id=? AND status='pending' ORDER BY created_at ASC").all(req.user.id)
    : db.prepare("SELECT * FROM claims WHERE approver_id=? AND status<>'pending' ORDER BY decided_at DESC LIMIT 200").all(req.user.id);
  res.json({ list: rows.map((r) => claimPublic(r, req.user)) });
});

router.get("/claims/:id", A.authRequired, (req, res) => {
  const r = getClaim(req.params.id);
  if (!r || !canView(req.user, r)) throw bad("报销单不存在", 404);
  res.json({ claim: claimPublic(r, req.user) });
});

/* ---------------- 审批 ---------------- */
function approve(me, r) {
  if (!canDecide(me, r)) throw bad("这张单不是提交给你审批的", 403);
  if (r.status === "approved") return false;
  db.prepare("UPDATE claims SET status='approved', reject_reason=NULL, decided_at=? WHERE id=?").run(Date.now(), r.id);
  if (r.user_id !== me.id) {
    notify([r.user_id], `你的报销 ${r.category} ${money(r.amount_cents)} 已通过（${me.name}）`, r.id,
      { title: "报销已通过", url: "/?v=home", tag: "bx-" + r.id });
  }
  return true;
}

router.post("/claims/:id/approve", A.authRequired, (req, res) => {
  const r = getClaim(req.params.id);
  if (!r) throw bad("报销单不存在", 404);
  approve(req.user, r);
  res.json({ claim: claimPublic(getClaim(r.id), req.user) });
});

router.post("/claims/approve-batch", A.authRequired, (req, res) => {
  const ids = idList((req.body || {}).ids);
  let n = 0;
  for (const id of ids) {
    const r = getClaim(id);
    if (r && r.status === "pending" && canDecide(req.user, r) && approve(req.user, r)) n++;
  }
  res.json({ count: n });
});

router.post("/claims/:id/reject", A.authRequired, (req, res) => {
  const me = req.user;
  const r = getClaim(req.params.id);
  if (!r) throw bad("报销单不存在", 404);
  if (!canDecide(me, r)) throw bad("这张单不是提交给你审批的", 403);
  const reason = String((req.body || {}).reason || "").trim().slice(0, 200);
  db.prepare("UPDATE claims SET status='rejected', reject_reason=?, decided_at=? WHERE id=?").run(reason || null, Date.now(), r.id);
  if (r.user_id !== me.id) {
    notify([r.user_id], `你的报销 ${r.category} ${money(r.amount_cents)} 被驳回${reason ? "：" + reason : ""}`, r.id,
      { title: "报销被驳回", url: "/?v=home", tag: "bx-" + r.id });
  }
  res.json({ claim: claimPublic(getClaim(r.id), me) });
});

/* ---------------- 月底统计 / 导出 / 结清 ---------------- */
// 当前用户能结清的范围：管理员/主管 = 全部已通过；其他人 = 自己审批通过的
function settleScope(u) {
  return A.isManager(u) ? { where: "1=1", args: [] } : { where: "approver_id = ?", args: [u.id] };
}

router.get("/stats", A.authRequired, (req, res) => {
  const me = req.user;
  const scope = settleScope(me);
  const month = /^\d{4}-\d{2}$/.test(req.query.month || "") ? req.query.month : "";
  const monthSql = month ? " AND substr(spent_on,1,7) = ?" : "";
  const monthArgs = month ? [month] : [];

  const months = db.prepare(`SELECT DISTINCT substr(spent_on,1,7) m FROM claims WHERE status='approved' AND ${scope.where} ORDER BY m DESC`)
    .all(...scope.args).map((x) => x.m);
  const rows = db.prepare(`SELECT * FROM claims WHERE status='approved' AND ${scope.where}${monthSql} ORDER BY spent_on ASC, created_at ASC`)
    .all(...scope.args, ...monthArgs);
  const pend = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(amount_cents),0) s FROM claims WHERE status='pending' AND ${scope.where}${monthSql}`)
    .get(...scope.args, ...monthArgs);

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
    scope: A.isManager(me) ? "all" : "mine",
    month, months,
    total, count: rows.length,
    byCategory: catList(cats),
    people: [...people.values()].map((p) => Object.assign(p, { cats: catList(p.cats) })).sort((a, b) => b.amount - a.amount),
    pending: { count: pend.c, amount: pend.s }
  });
});

function settleRows(u, ids) {
  if (!ids.length) throw bad("没有选中要报销的单子");
  return db.prepare(`SELECT * FROM claims WHERE id IN (${inList(ids)})`).all(...ids).filter((r) => canSettle(u, r));
}

router.post("/export", A.authRequired, (req, res) => {
  const rows = settleRows(req.user, idList((req.body || {}).ids));
  if (!rows.length) throw bad("这些单子已经结清或还没通过审批");
  const out = buildExport(rows);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="baoxiao.zip"; filename*=UTF-8''${encodeURIComponent(out.filename)}`);
  res.setHeader("X-Export-Count", String(out.count));
  res.setHeader("Cache-Control", "no-store");
  res.send(out.buffer);
});

// 已报销：删掉这些单子和它们的发票图片，只留一行结清记录。只处理"导出时那一批"的 id，
// 导出之后才审批通过的单不会被一起清掉。
router.post("/settle", A.authRequired, (req, res) => {
  const me = req.user;
  const rows = settleRows(me, idList((req.body || {}).ids));
  if (!rows.length) throw bad("这些单子已经结清或还没通过审批");
  const ids = rows.map((r) => r.id);
  const cents = rows.reduce((s, r) => s + r.amount_cents, 0);
  const byUser = new Map();
  for (const r of rows) {
    const p = byUser.get(r.user_id) || { name: r.user_name, count: 0, cents: 0 };
    p.count++; p.cents += r.amount_cents;
    byUser.set(r.user_id, p);
  }
  tx(() => {
    removeClaims(ids);
    db.prepare("INSERT INTO settlements(id,settled_by,settled_by_name,payees,claim_count,amount_cents,created_at) VALUES(?,?,?,?,?,?,?)")
      .run(uid(), me.id, me.name, [...byUser.values()].map((p) => p.name).join("、").slice(0, 1000), rows.length, cents, Date.now());
  });
  removeClaimFiles(ids);
  for (const [userId, p] of byUser) {
    if (userId === me.id) continue;
    notify([userId], `你的 ${p.count} 笔报销共 ${money(p.cents)} 已报销（${me.name}）`, null,
      { title: "报销已到账", url: "/?v=home", tag: "bx-settle" });
  }
  res.json({ count: rows.length, amount: cents });
});

router.get("/settlements", A.authRequired, (req, res) => {
  const rows = A.isManager(req.user)
    ? db.prepare("SELECT * FROM settlements ORDER BY created_at DESC LIMIT 30").all()
    : db.prepare("SELECT * FROM settlements WHERE settled_by=? ORDER BY created_at DESC LIMIT 30").all(req.user.id);
  res.json({ list: rows.map((r) => ({ id: r.id, by: r.settled_by_name, payees: r.payees, count: r.claim_count, amount: r.amount_cents, createdAt: r.created_at })) });
});

/* ---------------- 发票文件 ---------------- */
// 不走 authRequired：<img src> 带不上登录头，靠 claimPublic 里签发的限时签名鉴权
router.get("/files/:claimId/:fileId", (req, res) => {
  const { claimId, fileId } = req.params;
  if (!/^[A-Za-z0-9_-]+$/.test(claimId) || !/^[A-Za-z0-9_-]+\.[a-z]+$/.test(fileId)) throw bad("文件不存在", 404);
  if (!A.verifyFileSig(claimId, fileId, req.query.exp, req.query.sig)) throw bad("链接已过期，请刷新页面", 403);
  const abs = path.join(claimDir(claimId), fileId);
  if (!fs.existsSync(abs)) throw bad("文件不存在（可能已报销清空）", 404);
  res.setHeader("Cache-Control", "private, max-age=43200");
  res.sendFile(abs);
});

/* ---------------- 通知 ---------------- */
router.get("/notifications", A.authRequired, (req, res) => {
  const rows = db.prepare("SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 60").all(req.user.id);
  res.json({ list: rows.map((n) => ({ id: n.id, text: n.text, claimId: n.claim_id, createdAt: n.created_at, read: !!n.read_at })) });
});
router.post("/notifications/read-all", A.authRequired, (req, res) => {
  db.prepare("UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL").run(Date.now(), req.user.id);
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
  P.removeSubscription((req.body || {}).endpoint);
  res.json({ ok: true });
});

module.exports = router;
