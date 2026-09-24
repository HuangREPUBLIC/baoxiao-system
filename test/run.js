"use strict";
/**
 * 测试入口：npm test
 * 用临时数据目录 + 随机端口启动服务端（NODE_ENV=test 会在本系统自己的库里直接种几个测试账号），
 * 把「提交 → 管理员审批 → 统计 → 确认已报销 → 选择删除记录」整条流程和权限边界都走一遍，最后自动清理。
 * 不碰真实的 data/ 目录，也不碰跟单系统的库。
 * 假账号：吴管理(admin) 张三(业务员) 李四(业务主管，岗位模板 template=supervisor) 王五(下厂员) 已离职(deleted)
 * 审批人由管理员任命，全公司只有一个；还没任命时管理员暂时兼任——前面的测试都跑在「没任命」这个状态下，
 * 最后一个测试专门验证任命之后的权限：审批人能操作，管理员和主管（业务主管/技术主管这类岗位模板）只能看。
 */
const { spawn } = require("child_process");
const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ExcelJS = require("exceljs");

const PORT = 3950 + Math.floor(Math.random() * 40);
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "baoxiao-test-"));

const env = Object.assign({}, process.env, { NODE_ENV: "test", PORT: String(PORT), DATA_DIR });
delete env.GENDAN_DB;
const server = spawn(process.execPath, [path.join(__dirname, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
server.stdout.on("data", (d) => { serverLog += d; });
server.stderr.on("data", (d) => { serverLog += d; });

function cleanup() {
  try { server.kill(); } catch (e) { }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (e) { }
}
process.on("exit", cleanup);
process.on("SIGINT", () => { cleanup(); process.exit(1); });

async function waitForServer(ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { await fetch(BASE + "/"); return; } catch (e) { }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("服务没起来：\n" + serverLog);
}

async function call(method, p, opts = {}) {
  const headers = {};
  if (opts.token) headers.Authorization = "Bearer " + opts.token;
  let body;
  if (opts.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(opts.json); }
  else if (opts.form) body = opts.form;
  const r = await fetch(BASE + p, { method, headers, body });
  const ct = r.headers.get("content-type") || "";
  const data = ct.includes("json") ? await r.json() : Buffer.from(await r.arrayBuffer());
  return { status: r.status, data, headers: r.headers };
}
const apiCall = (method, p, opts) => call(method, "/api" + p, opts);

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.4\n% fake invoice\n");
// 发票跟跟单系统一样先逐张上传，提交报销时只带文件 id
function uploadFile(token, f) {
  const fd = new FormData();
  fd.append("file", new Blob([f.data], { type: f.type }), f.name);
  return apiCall("POST", "/upload", { token, form: fd });
}
async function claimBody(token, fields, files = []) {
  const ids = [];
  for (const f of files) {
    const r = await uploadFile(token, f);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    ids.push(r.data.id);
  }
  return Object.assign({ files: ids }, fields);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 以前能传 PDF，老单子上还挂着：直接写库 + 放文件，模拟一张这样的老单子（导出、查看都要照样能用）
function legacyPdf(claim, name) {
  const { DatabaseSync } = require("node:sqlite");
  const d = new DatabaseSync(path.join(DATA_DIR, "baoxiao.db"));
  try {
    const id = "legacy" + Date.now() + ".pdf";
    fs.writeFileSync(path.join(DATA_DIR, "bx_files", claim.id, id), PDF);
    const files = JSON.parse(d.prepare("SELECT files FROM claims WHERE id=?").get(claim.id).files);
    files.push({ id, name, type: "application/pdf", size: PDF.length });
    d.prepare("UPDATE claims SET files=? WHERE id=?").run(JSON.stringify(files), claim.id);
  } finally { d.close(); }
  return claim;
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const T = {};      // 各测试之间共享的 token / 报销单

test("登录：密码错、离职账号都拒绝；正确账号拿到 token", async () => {
  assert.equal((await apiCall("POST", "/login", { json: { phone: "13800000001", password: "wrong" } })).status, 400);
  assert.equal((await apiCall("POST", "/login", { json: { phone: "13800000009", password: "123456" } })).status, 400);
  for (const [key, phone] of [["admin", "13800000000"], ["zhang", "13800000001"], ["li", "13800000002"], ["wang", "13800000003"]]) {
    const r = await apiCall("POST", "/login", { json: { phone, password: "123456" } });
    assert.equal(r.status, 200, key + " 登录失败");
    T[key] = r.data.token;
  }
  assert.equal((await apiCall("GET", "/me")).status, 401);
});

test("/me：还没任命审批人时管理员兼任；主管默认能看审批/统计但不能操作，业务员看不到", async () => {
  const z = (await apiCall("GET", "/me", { token: T.zhang })).data;
  assert.equal(z.user.name, "张三");
  assert.equal(z.user.roleLabel, "业务员");
  assert.equal(z.canView, false);
  assert.equal(z.canAct, false);
  const li = (await apiCall("GET", "/me", { token: T.li })).data;
  assert.equal(li.user.roleLabel, "业务主管");
  assert.equal(li.user.isSupervisor, true);
  assert.equal(li.canView, true, "主管默认能看，不用等任命");
  assert.equal(li.canAct, false, "但主管不能审批、不能确认已报销");
  const a = (await apiCall("GET", "/me", { token: T.admin })).data;
  assert.equal(a.canView, true);
  assert.equal(a.canAct, true, "还没任命，管理员暂时兼任审批人");
  assert.equal(a.approver, null, "还没任命");
  assert.equal(a.user.isApprover, true);
  assert.equal(a.user.isAdmin, true);
  for (const p of ["/claims/approvals", "/stats", "/settlements"]) {
    assert.equal((await apiCall("GET", p, { token: T.zhang })).status, 403, p);
    assert.equal((await apiCall("GET", p, { token: T.li })).status, 200, p + "（主管能看）");
  }
  assert.equal((await apiCall("POST", "/export", { token: T.li, json: { ids: [] } })).status, 403, "导出还是只有审批人能做");
  assert.equal((await apiCall("GET", "/approvers", { token: T.zhang })).status, 404, "不再有选审批人的接口");
  assert.equal((await apiCall("GET", "/approver", { token: T.zhang })).status, 403, "任命只有管理员能碰");
  assert.equal((await apiCall("GET", "/approver", { token: T.li })).status, 403, "主管也不能任命审批人");
  assert.equal((await apiCall("PUT", "/approver", { token: T.li, json: { userId: "u_li" } })).status, 403);
});

test("新增员工：只有管理员和审批人能加，要校验手机号/岗位，初始密码固定 123456", async () => {
  assert.equal((await apiCall("GET", "/staff", { token: T.zhang })).status, 403, "业务员不能看");
  assert.equal((await apiCall("POST", "/staff", { token: T.zhang, json: { name: "赵六", phone: "13900000001", role: "sales" } })).status, 403);

  const d = (await apiCall("GET", "/staff", { token: T.admin })).data;
  assert.ok(d.roles.some((r) => r.k === "sales"), "岗位列表带着从跟单系统搬过来的定义");
  assert.ok(d.list.some((u) => u.id === "u_zhang"), "在职员工看得到");
  assert.ok(!d.list.some((u) => u.id === "u_gone"), "离职的直接不显示了");

  const badBody = (over) => ({ name: "赵六", phone: "13900000001", role: "sales", ...over });
  assert.equal((await apiCall("POST", "/staff", { token: T.admin, json: badBody({ phone: "138" }) })).status, 400, "手机号格式");
  assert.equal((await apiCall("POST", "/staff", { token: T.admin, json: badBody({ role: "boss" }) })).status, 400, "岗位不存在");
  assert.equal((await apiCall("POST", "/staff", { token: T.admin, json: badBody({ phone: "13800000001" }) })).status, 400, "手机号已经是张三的了");

  const created = await apiCall("POST", "/staff", { token: T.admin, json: badBody({}) });
  assert.equal(created.status, 200);
  assert.equal(created.data.user.roleLabel, "业务员");
  T.zhaoliuId = created.data.user.id;
  const login = await apiCall("POST", "/login", { json: { phone: "13900000001", password: "123456" } });
  assert.equal(login.status, 200, "初始密码固定 123456，立刻能登录");
  assert.equal(login.data.user.name, "赵六");

  // 审批人（不一定是管理员）也能加人
  assert.equal((await apiCall("PUT", "/approver", { token: T.admin, json: { userId: "u_wang" } })).status, 200);
  const asApprover = await apiCall("POST", "/staff", { token: T.wang, json: { name: "孙七", phone: "13900000002", role: "admin" } });
  assert.equal(asApprover.status, 200);
  assert.equal(asApprover.data.user.roleLabel, "管理员");
  assert.equal((await apiCall("PUT", "/approver", { token: T.admin, json: {} })).status, 200, "恢复到没任命的状态");
});

test("编辑员工：管理员/审批人能改资料、改岗位、重置密码；删除是标记离职，不能删自己", async () => {
  const zl = T.zhaoliuId;    // 上一个测试新增的「赵六」，随便改不影响别的测试
  assert.equal((await apiCall("PUT", `/staff/${zl}`, { token: T.li, json: { name: "赵六", phone: "13900000001", role: "sales" } })).status, 403, "主管不能编辑");
  assert.equal((await apiCall("PUT", "/staff/does-not-exist", { token: T.admin, json: { name: "x", phone: "13900000009", role: "sales" } })).status, 400, "员工不存在");
  assert.equal((await apiCall("PUT", `/staff/${zl}`, { token: T.admin, json: { name: "赵六", phone: "13800000001", role: "sales" } })).status, 400, "手机号跟张三撞了");

  // 改名字、改成主管岗位、重置密码
  const r1 = await apiCall("PUT", `/staff/${zl}`, { token: T.admin, json: { name: "赵六六", phone: "13900000001", role: "r_boss", password: "reset123" } });
  assert.equal(r1.status, 200);
  assert.equal(r1.data.user.name, "赵六六");
  assert.equal(r1.data.user.roleLabel, "业务主管");
  assert.equal((await apiCall("POST", "/login", { json: { phone: "13900000001", password: "123456" } })).status, 400, "老密码不能用了");
  const zlToken = (await apiCall("POST", "/login", { json: { phone: "13900000001", password: "reset123" } })).data.token;
  assert.equal((await apiCall("GET", "/me", { token: zlToken })).data.user.name, "赵六六", "改完立刻生效，不用重新登录");

  // 删除：主管不能删，不能删自己，删完立刻登不进去、管理列表里直接不显示了
  assert.equal((await apiCall("DELETE", `/staff/${zl}`, { token: T.li })).status, 403, "主管不能删");
  assert.equal((await apiCall("DELETE", "/staff/u_admin", { token: T.admin })).status, 400, "不能删自己");
  const del = await apiCall("DELETE", `/staff/${zl}`, { token: T.admin });
  assert.equal(del.status, 200);
  assert.equal((await apiCall("POST", "/login", { json: { phone: "13900000001", password: "reset123" } })).status, 400, "删除后登不进去了");
  const after = (await apiCall("GET", "/staff", { token: T.admin })).data;
  assert.ok(!after.list.some((u) => u.id === zl), "删除后管理列表里直接不显示了");
});

test("修改密码：只能改自己的，原密码要对，改完新密码能登录、老密码不能用了", async () => {
  assert.equal((await apiCall("PUT", "/me/password", { json: { oldPassword: "123456", newPassword: "abcdef" } })).status, 401, "没登录不能改");
  assert.equal((await apiCall("PUT", "/me/password", { token: T.wang, json: { oldPassword: "wrong", newPassword: "abcdef" } })).status, 400, "原密码不对");
  assert.equal((await apiCall("PUT", "/me/password", { token: T.wang, json: { oldPassword: "123456", newPassword: "123" } })).status, 400, "新密码太短");
  assert.equal((await apiCall("PUT", "/me/password", { token: T.wang, json: { oldPassword: "123456", newPassword: "newpass1" } })).status, 200);
  assert.equal((await apiCall("POST", "/login", { json: { phone: "13800000003", password: "123456" } })).status, 400, "老密码不能用了");
  assert.equal((await apiCall("POST", "/login", { json: { phone: "13800000003", password: "newpass1" } })).status, 200, "新密码能登录");
});

test("提交报销：不用选审批人，金额按分存、只收图片、中文文件名不乱码、通知管理员", async () => {
  const txt = await uploadFile(T.zhang, { data: Buffer.from("x"), type: "text/plain", name: "note.txt" });
  assert.equal(txt.status, 400, "不是图片的上传直接拒绝");
  assert.equal((await uploadFile(T.zhang, { data: PDF, type: "application/pdf", name: "电子发票.pdf" })).status, 400, "跟跟单系统一样只收图片");
  assert.equal((await uploadFile(null, { data: PNG, type: "image/png", name: "a.png" })).status, 401, "没登录不能上传");
  const body = await claimBody(T.zhang, { category: "车费", amount: "45.5", spentOn: "2026-08-09", reason: "去惠锦一厂" }, [
    { data: PNG, type: "image/png", name: "发票1.png" },
    { data: PNG, type: "image/png", name: "发票2.png" }
  ]);
  const staged = path.join(DATA_DIR, "bx_tmp", body.files[0]);
  assert.ok(fs.existsSync(staged), "上传后先放在临时目录");
  const r = await apiCall("POST", "/claims", { token: T.zhang, json: body });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const c = r.data.claim;
  assert.equal(c.amount, 4550);
  assert.equal(c.status, "pending");
  assert.equal(c.approverName, "");
  assert.deepEqual(c.files.map((f) => f.name), ["发票1.png", "发票2.png"], "按上传顺序排");
  assert.ok(!fs.existsSync(staged), "提交后挪走了");
  assert.ok(fs.existsSync(path.join(DATA_DIR, "bx_files", c.id, body.files[0])), "挪进了报销单目录");
  assert.equal((await apiCall("POST", "/claims", { token: T.zhang, json: body })).status, 400, "同一个文件不能再挂到第二张单上");
  T.c1 = legacyPdf(c, "电子发票.pdf");
  const meA = (await apiCall("GET", "/me", { token: T.admin })).data;
  assert.equal(meA.counts.toApprove, 1);
  assert.equal(meA.counts.unread, 1);
  const n = (await apiCall("GET", "/notifications", { token: T.admin })).data.list[0];
  assert.match(n.text, /张三 提交了报销：车费 ¥45\.50，等待审批/);
  assert.equal((await apiCall("GET", "/notifications", { token: T.li })).data.list.length, 0, "主管不收审批通知");
  const pend = (await apiCall("GET", "/claims/approvals", { token: T.admin })).data.list;
  assert.deepEqual(pend.map((x) => x.id), [c.id]);
});

test("发票文件：签名链接能取到原文件，改签名/过期被拒；链接在同一时段内不变（能缓存）", async () => {
  const f = T.c1.files.find((x) => x.type === "image/png");
  const ok = await call("GET", f.url);
  assert.equal(ok.status, 200);
  assert.ok(Buffer.compare(ok.data, PNG) === 0);
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await call("GET", f.url.replace(/sig=[^&]+/, "sig=AAAA"))).status, 403);
  assert.equal((await call("GET", f.url.replace(/exp=\d+/, "exp=1000"))).status, 403);
  assert.equal((await call("GET", `/api/files/${T.c1.id}/..%2F..%2Fbaoxiao.db?exp=9999999999999&sig=x`)).status, 404);
  const again = (await apiCall("GET", "/claims/" + T.c1.id, { token: T.zhang })).data.claim.files.find((x) => x.type === "image/png");
  assert.equal(again.url, f.url);
});

test("参数校验：金额格式、日期必须真实且不是未来、文件内容必须真是图片、只能用自己传的文件", async () => {
  const bad = (fields) => apiCall("POST", "/claims", { token: T.zhang,
    json: Object.assign({ category: "车费", amount: "10", spentOn: "2026-08-01" }, fields) });
  assert.equal((await bad({ amount: "1.234" })).status, 400);
  assert.equal((await bad({ amount: "0" })).status, 400);
  assert.equal((await bad({ amount: "abc" })).status, 400);
  assert.equal((await bad({ spentOn: "8月1日" })).status, 400);
  assert.equal((await bad({ spentOn: "2026-02-30" })).status, 400);
  assert.equal((await bad({ spentOn: "2099-01-01" })).status, 400);
  assert.equal((await bad({ category: "" })).status, 400);
  assert.equal((await bad({ files: "abc" })).status, 400);
  assert.equal((await bad({ files: ["../../baoxiao.db"] })).status, 400);
  const fake = await uploadFile(T.zhang, { data: Buffer.from("<script>alert(1)</script>"), type: "image/png", name: "x.png" });
  assert.equal(fake.status, 400);
  assert.match(fake.data.error, /不是有效的图片/);
  assert.deepEqual(fs.readdirSync(path.join(DATA_DIR, "bx_tmp")), [], "假图片不能留在临时目录");
  const others = await uploadFile(T.wang, { data: PNG, type: "image/png", name: "w.png" });
  const stolen = await bad({ files: [others.data.id] });
  assert.equal(stolen.status, 400, "别人传的文件不能挂到自己的单上");
  assert.match(stolen.data.error, /已失效/);
  const mine = (await apiCall("GET", "/claims/mine", { token: T.zhang })).data.list;
  assert.equal(mine.length, 1, "校验失败的不能留下单子");
});

test("权限：别的员工看不到、主管能看但批不了、只有管理员能批", async () => {
  assert.equal((await apiCall("GET", "/claims/" + T.c1.id, { token: T.wang })).status, 404);
  assert.equal((await apiCall("GET", "/claims/" + T.c1.id, { token: T.li })).status, 200, "主管能看别人的单");
  assert.equal((await apiCall("POST", `/claims/${T.c1.id}/approve`, { token: T.wang, json: { version: T.c1.version } })).status, 404);
  assert.equal((await apiCall("POST", `/claims/${T.c1.id}/approve`, { token: T.zhang, json: { version: T.c1.version } })).status, 403);
  assert.equal((await apiCall("POST", `/claims/${T.c1.id}/approve`, { token: T.li, json: { version: T.c1.version } })).status, 403, "主管也不能批");
  assert.equal((await apiCall("POST", `/claims/${T.c1.id}/reject`, { token: T.zhang, json: {} })).status, 403);
  assert.equal((await apiCall("GET", "/claims/" + T.c1.id, { token: T.admin })).status, 200);
});

test("驳回 → 修改重新提交 → 通过（记下是谁批的）；已通过的本人不能改也不能删", async () => {
  const r2 = await apiCall("POST", "/claims", { token: T.zhang, json: await claimBody(T.zhang,
    { category: "快递费", amount: "13", spentOn: "2026-08-16", reason: "" },
    [{ data: PNG, type: "image/png", name: "a.png" }]) });
  T.c2 = r2.data.claim;
  const rj = await apiCall("POST", `/claims/${T.c2.id}/reject`, { token: T.admin, json: { reason: "发票看不清" } });
  assert.equal(rj.data.claim.status, "rejected");
  assert.equal(rj.data.claim.approverName, "吴管理");
  const notes = (await apiCall("GET", "/notifications", { token: T.zhang })).data.list;
  assert.match(notes[0].text, /被驳回：发票看不清/);

  // 修改：删掉原来那张图，换一张新的
  const oldFile = path.join(DATA_DIR, "bx_files", T.c2.id, T.c2.files[0].id);
  assert.ok(fs.existsSync(oldFile));
  assert.equal((await apiCall("PUT", "/claims/" + T.c2.id, { token: T.zhang, json:
    { category: "快递费", amount: "20", spentOn: "2026-08-16" } })).status, 400, "缺文件清单不能当成全删");
  assert.ok(fs.existsSync(oldFile));
  const up = await apiCall("PUT", "/claims/" + T.c2.id, { token: T.zhang, json: await claimBody(T.zhang,
    { category: "快递费", amount: "20", spentOn: "2026-08-16", reason: "补拍发票" },
    [{ data: PNG, type: "image/png", name: "b.png" }]) });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  assert.equal(up.data.claim.status, "pending");
  assert.equal(up.data.claim.amount, 2000);
  assert.equal(up.data.claim.approverName, "");
  assert.deepEqual(up.data.claim.files.map((f) => f.name), ["b.png"]);
  assert.ok(!fs.existsSync(oldFile), "被移除的旧图应从磁盘删掉");
  T.c2 = up.data.claim;
  // 保留原来的、再加一张：顺序照前端给的来
  const more = await claimBody(T.zhang, { category: "快递费", amount: "20", spentOn: "2026-08-16", reason: "补拍发票" },
    [{ data: PNG, type: "image/png", name: "c.png" }]);
  more.files = more.files.concat([T.c2.files[0].id]);
  const up2 = await apiCall("PUT", "/claims/" + T.c2.id, { token: T.zhang, json: more });
  assert.equal(up2.status, 200, JSON.stringify(up2.data));
  assert.deepEqual(up2.data.claim.files.map((f) => f.name), ["c.png", "b.png"]);
  T.c2 = up2.data.claim;

  const ok = await apiCall("POST", `/claims/${T.c1.id}/approve`, { token: T.admin, json: { version: T.c1.version } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.claim.status, "approved");
  assert.equal(ok.data.claim.approverName, "吴管理");
  T.c1 = ok.data.claim;
  assert.equal((await apiCall("DELETE", "/claims/" + T.c1.id, { token: T.zhang })).status, 400);
  assert.equal((await apiCall("PUT", "/claims/" + T.c1.id, { token: T.zhang, json:
    { category: "车费", amount: "1", spentOn: "2026-08-09", files: [] } })).status, 400);
});

test("审批要核对版本：看到之后单子被改过，单个审批和批量审批都拒绝", async () => {
  const r = await apiCall("POST", "/claims", { token: T.zhang, json: { category: "车费", amount: "10", spentOn: "2026-08-20" } });
  const seen = r.data.claim;
  const up = await apiCall("PUT", "/claims/" + seen.id, { token: T.zhang, json:
    { category: "车费", amount: "1000", spentOn: "2026-08-20", files: [] } });
  assert.equal(up.data.claim.amount, 100000);
  assert.ok(up.data.claim.version > seen.version);
  const stale = await apiCall("POST", `/claims/${seen.id}/approve`, { token: T.admin, json: { version: seen.version } });
  assert.equal(stale.status, 409);
  assert.equal((await apiCall("POST", `/claims/${seen.id}/approve`, { token: T.admin, json: {} })).status, 409);
  const b = await apiCall("POST", "/claims/approve-batch", { token: T.admin, json: { items: [{ id: seen.id, version: seen.version }] } });
  assert.equal(b.data.count, 0);
  assert.deepEqual(b.data.skipped, [seen.id]);
  assert.equal((await apiCall("GET", "/claims/" + seen.id, { token: T.admin })).data.claim.status, "pending");
  assert.equal((await apiCall("DELETE", "/claims/" + seen.id, { token: T.zhang })).status, 200);
});

test("管理员自己提交 = 直接通过", async () => {
  const r = await apiCall("POST", "/claims", { token: T.admin, json:
    { category: "电费", amount: "1710.78", spentOn: "2026-08-31", reason: "8月电费" } });
  assert.equal(r.data.claim.status, "approved");
  assert.equal(r.data.claim.approverName, "吴管理");
  T.c3 = r.data.claim;
});

test("月底统计：按人按类别合计，按月筛选", async () => {
  const s = (await apiCall("GET", "/stats", { token: T.admin })).data;
  assert.equal(s.total, 4550 + 171078);
  assert.equal(s.count, 2);
  assert.equal(s.pending.count, 1);
  assert.equal(s.pending.amount, 2000);
  assert.deepEqual(s.people.map((p) => p.userName), ["吴管理", "张三"]);   // 金额大的在前
  assert.deepEqual(s.byCategory.map((x) => x.category), ["电费", "车费"]);
  assert.deepEqual(s.months, ["2026-08"]);
  assert.equal((await apiCall("GET", "/stats?month=2026-07", { token: T.admin })).data.count, 0);
  assert.equal((await apiCall("GET", "/stats?month[]=2026-08", { token: T.admin })).status, 200, "奇怪的参数不能 500");
});

test("导出明细：直接一个 Excel 文件（不是 zip），汇总页 + 每人明细，发票是嵌在表格里的真实图片", async () => {
  assert.equal((await apiCall("POST", "/export", { token: T.wang, json: { ids: [T.c1.id] } })).status, 403);
  const r = await apiCall("POST", "/export", { token: T.admin, json: { ids: [T.c1.id, T.c3.id, T.c2.id] } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /spreadsheetml/);
  assert.match(decodeURIComponent(r.headers.get("content-disposition")), /报销明细_2026年8月_2人_1756\.28元\.xlsx/);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(r.data);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ["汇总", "吴管理", "张三"], "未通过的单不能被导出");
  const sum = wb.getWorksheet("汇总");
  assert.deepEqual(sum.getRow(1).values.slice(1, 4), ["报销人", "笔数", "金额"]);
  assert.deepEqual(sum.getRow(sum.rowCount).values.slice(1, 4), ["合计", 2, 1756.28]);

  const zs = wb.getWorksheet("张三");
  assert.deepEqual(zs.getRow(1).values.slice(1, 6), ["日期", "金额", "类别", "描述", "发票图片"]);
  const row = zs.getRow(2);
  assert.equal(row.getCell(1).value.toISOString().slice(0, 10), "2026-08-09");
  assert.equal(row.getCell(1).numFmt, 'yyyy"年"m"月"d"日"');
  assert.equal(row.getCell(2).value, 45.5);
  assert.equal(row.getCell(3).value, "车费");
  const imgs = zs.getImages();
  assert.equal(imgs.length, 2, "两张 PNG 发票都要作为真实图片嵌进表格");
  assert.equal(Math.floor(imgs[0].range.tl.nativeRow), 1, "图片放在这张单子那一行");
  const media = wb.model.media.find((m) => m.index === Number(imgs[0].imageId));
  assert.ok(media && Buffer.compare(Buffer.from(media.buffer), PNG) === 0, "嵌进去的就是原图");
  assert.ok([5, 6, 7].some((c) => String(row.getCell(c).value || "").includes("电子发票.pdf")), "老单子里的 PDF 放不进格子，写上文件名");
  assert.equal(zs.getRow(zs.rowCount).getCell(1).value, "汇总");
  assert.equal(wb.getWorksheet("吴管理").getImages().length, 0);
});

test("导出：怪名字（History、单引号、大小写重名）不能让 Excel 报错", async () => {
  // export.js 会连带加载 db.js：让它也用测试的临时目录和假员工库，别去碰真实数据
  Object.assign(process.env, { NODE_ENV: "test", DATA_DIR });
  delete process.env.GENDAN_DB;
  const { sheetNameFor } = require("../server/export");
  const used = new Set(["汇总"]);
  assert.equal(sheetNameFor("History", used), "报销人");
  assert.equal(sheetNameFor("'Tom'", used), "Tom");
  assert.equal(sheetNameFor("tom", used), "tom(2)");
  assert.equal(sheetNameFor("a[b]:c", used), "a_b__c");
});

test("已报销：核对版本号 → 标记已报销（记录先保留）→ 再选择删除记录和图片", async () => {
  const s = (await apiCall("GET", "/stats", { token: T.admin })).data;
  const items = s.people.flatMap((p) => p.claims.map((c) => ({ id: c.id, version: c.version })));
  assert.equal(items.length, 2);
  assert.equal((await apiCall("POST", "/settle", { token: T.zhang, json: { items } })).status, 403);
  const stale = items.map((it, i) => (i === 0 ? { id: it.id, version: it.version - 1 } : it));
  assert.equal((await apiCall("POST", "/settle", { token: T.admin, json: { items: stale } })).status, 409);
  assert.equal((await apiCall("POST", "/settle", { token: T.admin, json: { items: items.concat([{ id: T.c2.id, version: T.c2.version }]) } })).status, 409,
    "待审批的单混进来要整批拒绝");

  const r = await apiCall("POST", "/settle", { token: T.admin, json: { items } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.count, 2);
  assert.equal(r.data.amount, 175628);
  assert.equal(r.data.files, 3);

  // 先保留：记录还在、标记为已报销、不能再改/删/驳回，文件也还在
  const c1 = (await apiCall("GET", "/claims/" + T.c1.id, { token: T.zhang })).data.claim;
  assert.equal(c1.status, "settled");
  assert.ok(c1.settledAt);
  assert.equal(c1.can.edit, false);
  assert.equal(c1.can.delete, false);
  assert.ok(fs.existsSync(path.join(DATA_DIR, "bx_files", T.c1.id)));
  assert.equal((await apiCall("POST", `/claims/${T.c1.id}/reject`, { token: T.admin, json: {} })).status, 400);
  const st = (await apiCall("GET", "/stats", { token: T.admin })).data;
  assert.equal(st.count, 0);
  assert.equal(st.pending.count, 1);
  let sl = (await apiCall("GET", "/settlements", { token: T.admin })).data.list;
  assert.equal(sl.length, 1);
  assert.equal(sl[0].kept, 2);
  assert.equal(sl[0].amount, 175628);
  const notes = (await apiCall("GET", "/notifications", { token: T.zhang })).data.list;
  assert.match(notes[0].text, /你的 1 笔报销共 ¥45\.50 已报销/);
  assert.equal((await apiCall("POST", "/settle", { token: T.admin, json: { items } })).status, 409, "不能重复报销");

  // 再选择删除
  assert.equal((await apiCall("POST", `/settlements/${r.data.id}/purge`, { token: T.zhang })).status, 403);
  const pg = await apiCall("POST", `/settlements/${r.data.id}/purge`, { token: T.admin });
  assert.equal(pg.data.count, 2);
  assert.ok(!fs.existsSync(path.join(DATA_DIR, "bx_files", T.c1.id)), "发票目录应被删除");
  assert.equal((await apiCall("GET", "/claims/" + T.c1.id, { token: T.zhang })).status, 404);
  assert.equal((await apiCall("GET", "/claims/" + T.c2.id, { token: T.zhang })).status, 200, "待审批的不受影响");
  sl = (await apiCall("GET", "/settlements", { token: T.admin })).data.list;
  assert.equal(sl[0].kept, 0, "结清记录那一行还留着");
});

test("删除自己待审批的单：记录和图片都删掉", async () => {
  const dir = path.join(DATA_DIR, "bx_files", T.c2.id);
  assert.ok(fs.existsSync(dir));
  assert.equal((await apiCall("DELETE", "/claims/" + T.c2.id, { token: T.wang })).status, 404);
  assert.equal((await apiCall("DELETE", "/claims/" + T.c2.id, { token: T.zhang })).status, 200);
  assert.ok(!fs.existsSync(dir));
  assert.equal((await apiCall("GET", "/me", { token: T.admin })).data.counts.toApprove, 0);
});

test("批量通过 + 通知已读 + 推送订阅校验", async () => {
  const items = [];
  for (const amt of ["1", "2"]) {
    const r = await apiCall("POST", "/claims", { token: T.wang, json: { category: "其他", amount: amt, spentOn: "2026-09-01" } });
    items.push({ id: r.data.claim.id, version: r.data.claim.version });
  }
  assert.equal((await apiCall("POST", "/claims/approve-batch", { token: T.zhang, json: { items } })).status, 403);
  const b = await apiCall("POST", "/claims/approve-batch", { token: T.admin, json: { items } });
  assert.equal(b.data.count, 2);
  const done = (await apiCall("GET", "/claims/approvals?tab=done", { token: T.admin })).data.list;
  assert.ok(items.every((it) => done.some((d) => d.id === it.id)));

  await apiCall("POST", "/notifications/read-all", { token: T.wang });
  assert.equal((await apiCall("GET", "/me", { token: T.wang })).data.counts.unread, 0);

  const sub = (endpoint) => apiCall("POST", "/push/subscribe", { token: T.wang, json: { subscription: { endpoint, keys: { p256dh: "k", auth: "a" } } } });
  assert.equal((await sub("http://push.example.com/x")).status, 400);
  assert.equal((await sub("https://127.0.0.1/x")).status, 400);
  assert.equal((await sub("https://localhost/x")).status, 400);
  assert.equal((await sub("https://fcm.googleapis.com/fcm/send/abc")).status, 200);
  assert.equal((await apiCall("POST", "/push/unsubscribe", { token: T.wang, json: { endpoint: "https://fcm.googleapis.com/fcm/send/abc" } })).status, 200);
  assert.equal((await apiCall("GET", "/push/public-key", { token: T.wang })).status, 200);
});

test("登录限流：同一个手机号连续输错 8 次后锁 15 分钟，不影响别人", async () => {
  for (let i = 0; i < 8; i++) {
    assert.equal((await apiCall("POST", "/login", { json: { phone: "13899999999", password: "x" + i } })).status, 400);
  }
  assert.equal((await apiCall("POST", "/login", { json: { phone: "13899999999", password: "x" } })).status, 429);
  assert.equal((await apiCall("POST", "/login", { json: { phone: "13800000001", password: "123456" } })).status, 200);
});

test("任命审批人：被任命的人能审批，管理员只剩查看", async () => {
  const me = (t) => apiCall("GET", "/me", { token: t }).then((r) => r.data);

  // 候选名单是跟单系统里的在职员工，离职的不在里面
  const lst = (await apiCall("GET", "/approver", { token: T.admin })).data;
  assert.equal(lst.approver, null);
  assert.ok(lst.staff.some((u) => u.id === "u_zhang" && u.name === "张三" && u.roleLabel === "业务员"));
  assert.ok(!lst.staff.some((u) => u.id === "u_gone"), "离职的不能被任命");
  assert.equal((await apiCall("PUT", "/approver", { token: T.admin, json: { userId: "u_gone" } })).status, 400);
  assert.equal((await apiCall("PUT", "/approver", { token: T.admin, json: { userId: "不存在" } })).status, 400);

  // 任命张三
  const set = await apiCall("PUT", "/approver", { token: T.admin, json: { userId: "u_zhang" } });
  assert.equal(set.status, 200);
  assert.deepEqual(set.data.approver, { id: "u_zhang", name: "张三" });
  const note = (await apiCall("GET", "/notifications", { token: T.zhang })).data.list[0];
  assert.match(note.text, /任命你为报销审批人/);

  // 张三现在能审批能操作；管理员看得到但不能操作
  const z = await me(T.zhang), a = await me(T.admin);
  assert.equal(z.canView, true); assert.equal(z.canAct, true); assert.equal(z.user.isApprover, true);
  assert.equal(a.canView, true, "管理员还是看得到审批和统计");
  assert.equal(a.canAct, false, "但管理员不能再操作");
  assert.deepEqual(a.approver, { id: "u_zhang", name: "张三" });
  assert.equal((await me(T.li)).canView, true, "主管不受任命影响，一直能看");
  assert.equal((await me(T.li)).canAct, false, "但主管还是不能操作");
  assert.equal((await me(T.wang)).canView, false, "下厂员没有主管模板，还是进不去");

  // 只读的接口：管理员、审批人、主管都能开；普通员工还是 403
  for (const p of ["/claims/approvals", "/stats", "/settlements"]) {
    assert.equal((await apiCall("GET", p, { token: T.admin })).status, 200, "管理员能看 " + p);
    assert.equal((await apiCall("GET", p, { token: T.zhang })).status, 200, "审批人能看 " + p);
    assert.equal((await apiCall("GET", p, { token: T.li })).status, 200, "主管能看 " + p);
    assert.equal((await apiCall("GET", p, { token: T.wang })).status, 403, p);
  }

  // 王五提交一笔：通知发给张三（不再发给管理员），管理员批不了，张三能批
  const sub = await apiCall("POST", "/claims", { token: T.wang, json: { category: "车费", amount: "8", spentOn: "2026-09-02" } });
  const c = sub.data.claim;
  assert.equal(c.status, "pending");
  assert.match((await apiCall("GET", "/notifications", { token: T.zhang })).data.list[0].text, /王五 提交了报销/);
  const seenByAdmin = (await apiCall("GET", "/claims/" + c.id, { token: T.admin })).data.claim;
  assert.equal(seenByAdmin.can.decide, false, "管理员的按钮要藏起来");
  assert.equal(seenByAdmin.can.delete, false);
  const denied = await apiCall("POST", `/claims/${c.id}/approve`, { token: T.admin, json: { version: c.version } });
  assert.equal(denied.status, 403);
  assert.match(denied.data.error, /只能查看/);
  assert.equal((await apiCall("POST", `/claims/${c.id}/reject`, { token: T.admin, json: {} })).status, 403);
  assert.equal((await apiCall("POST", "/claims/approve-batch", { token: T.admin, json: { items: [{ id: c.id, version: c.version }] } })).status, 403);
  const ok = await apiCall("POST", `/claims/${c.id}/approve`, { token: T.zhang, json: { version: c.version } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.claim.approverName, "张三");

  // 确认已报销：管理员 403，张三可以；导出明细管理员仍然能用（只读）
  const item = [{ id: c.id, version: ok.data.claim.version }];
  assert.equal((await apiCall("POST", "/settle", { token: T.admin, json: { items: item } })).status, 403);
  assert.equal((await apiCall("POST", "/export", { token: T.admin, json: { ids: [c.id] } })).status, 403, "导出明细也只有审批人能做");
  assert.equal((await apiCall("POST", "/export", { token: T.zhang, json: { ids: [c.id] } })).status, 200);
  const st = await apiCall("POST", "/settle", { token: T.zhang, json: { items: item } });
  assert.equal(st.status, 200);
  assert.equal((await apiCall("POST", `/settlements/${st.data.id}/purge`, { token: T.admin })).status, 403);
  assert.equal((await apiCall("POST", `/settlements/${st.data.id}/purge`, { token: T.zhang })).status, 200);

  // 张三自己提交的直接算通过（他是审批人）
  const own = await apiCall("POST", "/claims", { token: T.zhang, json: { category: "餐费", amount: "3", spentOn: "2026-09-02" } });
  assert.equal(own.data.claim.status, "approved");
  assert.equal(own.data.claim.approverName, "张三");

  // 取消任命：管理员重新兼任
  assert.equal((await apiCall("PUT", "/approver", { token: T.admin, json: {} })).status, 200);
  assert.equal((await me(T.admin)).canAct, true);
  assert.equal((await me(T.zhang)).canView, false);
  assert.equal((await apiCall("GET", "/claims/approvals", { token: T.zhang })).status, 403);
  await apiCall("DELETE", "/claims/" + own.data.claim.id, { token: T.admin });
});

test("删除结清记录：只有审批人能删；还保留着的记录和发票一起删，没保留的只删这一行", async () => {
  const own = await apiCall("POST", "/claims", { token: T.admin, json: await claimBody(T.admin,
    { category: "办公用品", amount: "66", spentOn: "2026-09-03" }, [{ data: PNG, type: "image/png", name: "p.png" }]) });
  const c = own.data.claim;
  const st = await apiCall("POST", "/settle", { token: T.admin, json: { items: [{ id: c.id, version: c.version }] } });
  assert.equal(st.status, 200);
  const sid = st.data.id;
  assert.equal((await apiCall("GET", "/settlements", { token: T.admin })).data.list.find((x) => x.id === sid).kept, 1);

  assert.equal((await apiCall("DELETE", "/settlements/" + sid, { token: T.zhang })).status, 403);
  assert.equal((await apiCall("DELETE", "/settlements/" + sid, { token: T.li })).status, 403, "主管只读，不能删");
  const del = await apiCall("DELETE", "/settlements/" + sid, { token: T.admin });
  assert.equal(del.status, 200);
  assert.equal(del.data.count, 1);
  assert.equal((await apiCall("GET", "/claims/" + c.id, { token: T.admin })).status, 404, "保留着的记录一起删了");
  assert.ok(!fs.existsSync(path.join(DATA_DIR, "bx_files", c.id)), "发票目录一起删了");
  let list = (await apiCall("GET", "/settlements", { token: T.admin })).data.list;
  assert.ok(!list.some((x) => x.id === sid), "结清记录这一行没了");

  // 记录早就删掉了的（kept=0）：只删这一行
  const empty = list.find((x) => x.kept === 0);
  assert.ok(empty, "前面的测试留下过 kept=0 的结清记录");
  const del2 = await apiCall("DELETE", "/settlements/" + empty.id, { token: T.admin });
  assert.equal(del2.data.count, 0);
  list = (await apiCall("GET", "/settlements", { token: T.admin })).data.list;
  assert.ok(!list.some((x) => x.id === empty.id));
  assert.equal((await apiCall("DELETE", "/settlements/" + empty.id, { token: T.admin })).status, 404);
});

test("写库失败：照片挪回临时目录、不留空目录，原样重新提交就能成功", async () => {
  const { DatabaseSync } = require("node:sqlite");
  const d = new DatabaseSync(path.join(DATA_DIR, "baoxiao.db"));
  d.exec("CREATE TRIGGER boom BEFORE INSERT ON claims WHEN NEW.reason = 'boom' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  try {
    const body = await claimBody(T.wang, { category: "其他", amount: "5", spentOn: "2026-09-05", reason: "boom" },
      [{ data: PNG, type: "image/png", name: "x.png" }]);
    const before = fs.readdirSync(path.join(DATA_DIR, "bx_files")).length;
    assert.equal((await apiCall("POST", "/claims", { token: T.wang, json: body })).status, 500);
    assert.ok(fs.existsSync(path.join(DATA_DIR, "bx_tmp", body.files[0])), "照片挪回了临时目录");
    assert.equal(fs.readdirSync(path.join(DATA_DIR, "bx_files")).length, before, "没留下空的报销单目录");
    d.exec("DROP TRIGGER boom");
    const again = await apiCall("POST", "/claims", { token: T.wang, json: body });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.equal(again.data.claim.files.length, 1);
    await apiCall("DELETE", "/claims/" + again.data.claim.id, { token: T.wang });
  } finally {
    d.exec("DROP TRIGGER IF EXISTS boom");
    d.close();
  }
});

test("临时照片：每人最多攒 120 张没提交的，多了就拒绝，不影响别人", async () => {
  let last;
  for (let i = 0; i < 125; i++) {
    last = await uploadFile(T.li, { data: PNG, type: "image/png", name: `p${i}.png` });
    if (last.status !== 200) break;
  }
  assert.equal(last.status, 429);
  assert.match(last.data.error, /太多还没提交/);
  assert.equal((await uploadFile(T.wang, { data: PNG, type: "image/png", name: "w.png" })).status, 200, "别人照常能传");
});

test("前端静态资源：首页、manifest 不缓存、单页兜底", async () => {
  const home = await call("GET", "/");
  assert.equal(home.status, 200);
  assert.match(home.data.toString(), /费用报销/);
  const mf = await call("GET", "/manifest.webmanifest");
  assert.match(mf.headers.get("cache-control"), /no-cache/);
  assert.equal((await call("GET", "/some/deep/link")).status, 200);
  assert.equal((await call("GET", "/icon-192.png")).status, 200);
  assert.equal((await apiCall("GET", "/nope", { token: T.admin })).status, 404);
});

(async () => {
  await waitForServer();
  await sleep(50);
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log("  ✓", name); }
    catch (e) { failed++; console.log("  ✗", name, "\n    ", e && e.stack ? e.stack.split("\n").slice(0, 3).join("\n     ") : e); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} 通过`);
  if (failed) console.log("\n--- 服务端日志 ---\n" + serverLog);
  cleanup();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); console.log(serverLog); cleanup(); process.exit(1); });
