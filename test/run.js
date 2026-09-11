"use strict";
/**
 * 测试入口：npm test
 * 用临时数据目录 + 随机端口启动服务端（NODE_ENV=test 会造一个假的跟单系统员工库），
 * 把「提交 → 管理员审批 → 统计 → 确认已报销 → 选择删除记录」整条流程和权限边界都走一遍，最后自动清理。
 * 不碰真实的 data/ 目录，也不碰跟单系统的库。
 * 假账号：吴管理(admin，唯一审批人) 张三(业务员) 李四(业务主管) 王五(下厂员) 已离职(deleted)
 */
const { spawn, spawnSync } = require("child_process");
const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const XLSX = require("xlsx");

const PORT = 3950 + Math.floor(Math.random() * 40);
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "baoxiao-test-"));

const env = Object.assign({}, process.env, { NODE_ENV: "test", PORT: String(PORT), DATA_DIR });
delete env.GENDAN_DB;
delete env.APPROVER_ROLES;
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

// 读 zip：只需要支持我们自己写的"存储"模式
function readZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, "zip 结尾标记缺失");
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let i = 0; i < n; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, "中央目录签名不对");
    const flags = buf.readUInt16LE(p + 8);
    const size = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32);
    const lo = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nl).toString("utf8");
    const lnl = buf.readUInt16LE(lo + 26), lel = buf.readUInt16LE(lo + 28);
    out[name] = { flags, data: buf.slice(lo + 30 + lnl + lel, lo + 30 + lnl + lel + size) };
    p += 46 + nl + el + cl;
  }
  return out;
}

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.4\n% fake invoice\n");
function claimForm(fields, files = []) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const f of files) fd.append("files", new Blob([f.data], { type: f.type }), f.name);
  return fd;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

test("/me：只有管理员能审批/看统计，业务员、主管都不能", async () => {
  const z = (await apiCall("GET", "/me", { token: T.zhang })).data;
  assert.equal(z.user.name, "张三");
  assert.equal(z.user.roleLabel, "业务员");
  assert.equal(z.canApprove, false);
  assert.equal(z.canStats, false);
  assert.equal((await apiCall("GET", "/me", { token: T.li })).data.canApprove, false, "主管也不是审批人");
  const a = (await apiCall("GET", "/me", { token: T.admin })).data;
  assert.equal(a.canApprove, true);
  assert.equal(a.user.isApprover, true);
  for (const p of ["/claims/approvals", "/stats", "/settlements"]) {
    assert.equal((await apiCall("GET", p, { token: T.zhang })).status, 403, p);
    assert.equal((await apiCall("GET", p, { token: T.li })).status, 403, p);
  }
  assert.equal((await apiCall("GET", "/approvers", { token: T.zhang })).status, 404, "不再有选审批人的接口");
});

test("提交报销：不用选审批人，金额按分存、只收图片和 PDF、中文文件名不乱码、通知管理员", async () => {
  const fd = claimForm({ category: "车费", amount: "45.5", spentOn: "2026-08-09", reason: "去惠锦一厂" }, [
    { data: PNG, type: "image/png", name: "发票1.png" },
    { data: PDF, type: "application/pdf", name: "电子发票.pdf" },
    { data: Buffer.from("x"), type: "text/plain", name: "note.txt" }
  ]);
  const r = await apiCall("POST", "/claims", { token: T.zhang, form: fd });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const c = r.data.claim;
  assert.equal(c.amount, 4550);
  assert.equal(c.status, "pending");
  assert.equal(c.approverName, "");
  assert.equal(c.files.length, 2);
  assert.deepEqual(c.files.map((f) => f.name).sort(), ["发票1.png", "电子发票.pdf"].sort());
  T.c1 = c;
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

test("参数校验：金额格式、日期必须真实且不是未来、文件内容必须真是图片", async () => {
  const bad = (fields, files) => apiCall("POST", "/claims", { token: T.zhang,
    form: claimForm(Object.assign({ category: "车费", amount: "10", spentOn: "2026-08-01" }, fields), files) });
  assert.equal((await bad({ amount: "1.234" })).status, 400);
  assert.equal((await bad({ amount: "0" })).status, 400);
  assert.equal((await bad({ amount: "abc" })).status, 400);
  assert.equal((await bad({ spentOn: "8月1日" })).status, 400);
  assert.equal((await bad({ spentOn: "2026-02-30" })).status, 400);
  assert.equal((await bad({ spentOn: "2099-01-01" })).status, 400);
  assert.equal((await bad({ category: "" })).status, 400);
  const fake = await bad({}, [{ data: Buffer.from("<script>alert(1)</script>"), type: "image/png", name: "x.png" }]);
  assert.equal(fake.status, 400);
  assert.match(fake.data.error, /不是有效的图片/);
  const mine = (await apiCall("GET", "/claims/mine", { token: T.zhang })).data.list;
  assert.equal(mine.length, 1, "校验失败的不能留下单子");
});

test("权限：别的员工看不到、只有管理员能批", async () => {
  assert.equal((await apiCall("GET", "/claims/" + T.c1.id, { token: T.wang })).status, 404);
  assert.equal((await apiCall("GET", "/claims/" + T.c1.id, { token: T.li })).status, 404);
  assert.equal((await apiCall("POST", `/claims/${T.c1.id}/approve`, { token: T.wang, json: { version: T.c1.version } })).status, 404);
  assert.equal((await apiCall("POST", `/claims/${T.c1.id}/approve`, { token: T.zhang, json: { version: T.c1.version } })).status, 403);
  assert.equal((await apiCall("POST", `/claims/${T.c1.id}/reject`, { token: T.zhang, json: {} })).status, 403);
  assert.equal((await apiCall("GET", "/claims/" + T.c1.id, { token: T.admin })).status, 200);
});

test("驳回 → 修改重新提交 → 通过（记下是谁批的）；已通过的本人不能改也不能删", async () => {
  const r2 = await apiCall("POST", "/claims", { token: T.zhang, form: claimForm(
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
  assert.equal((await apiCall("PUT", "/claims/" + T.c2.id, { token: T.zhang, form: claimForm(
    { category: "快递费", amount: "20", spentOn: "2026-08-16" }) })).status, 400, "缺 keepFiles 不能当成全删");
  assert.ok(fs.existsSync(oldFile));
  const up = await apiCall("PUT", "/claims/" + T.c2.id, { token: T.zhang, form: claimForm(
    { category: "快递费", amount: "20", spentOn: "2026-08-16", reason: "补拍发票", keepFiles: "[]" },
    [{ data: PNG, type: "image/png", name: "b.png" }]) });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  assert.equal(up.data.claim.status, "pending");
  assert.equal(up.data.claim.amount, 2000);
  assert.equal(up.data.claim.approverName, "");
  assert.equal(up.data.claim.files.length, 1);
  assert.ok(!fs.existsSync(oldFile), "被移除的旧图应从磁盘删掉");
  T.c2 = up.data.claim;

  const ok = await apiCall("POST", `/claims/${T.c1.id}/approve`, { token: T.admin, json: { version: T.c1.version } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.claim.status, "approved");
  assert.equal(ok.data.claim.approverName, "吴管理");
  T.c1 = ok.data.claim;
  assert.equal((await apiCall("DELETE", "/claims/" + T.c1.id, { token: T.zhang })).status, 400);
  assert.equal((await apiCall("PUT", "/claims/" + T.c1.id, { token: T.zhang, form: claimForm(
    { category: "车费", amount: "1", spentOn: "2026-08-09", keepFiles: "[]" }) })).status, 400);
});

test("审批要核对版本：看到之后单子被改过，单个审批和批量审批都拒绝", async () => {
  const r = await apiCall("POST", "/claims", { token: T.zhang, form: claimForm({ category: "车费", amount: "10", spentOn: "2026-08-20" }) });
  const seen = r.data.claim;
  const up = await apiCall("PUT", "/claims/" + seen.id, { token: T.zhang, form: claimForm(
    { category: "车费", amount: "1000", spentOn: "2026-08-20", keepFiles: "[]" }) });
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
  const r = await apiCall("POST", "/claims", { token: T.admin, form: claimForm(
    { category: "电费", amount: "1710.78", spentOn: "2026-08-31", reason: "8月电费" }) });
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

test("导出明细（可选）：zip 里有 Excel（汇总+每人明细）和按人分文件夹的发票，文件名 UTF-8", async () => {
  assert.equal((await apiCall("POST", "/export", { token: T.wang, json: { ids: [T.c1.id] } })).status, 403);
  const r = await apiCall("POST", "/export", { token: T.admin, json: { ids: [T.c1.id, T.c3.id, T.c2.id] } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/zip");
  assert.match(decodeURIComponent(r.headers.get("content-disposition")), /报销_2026年8月_2人_1756\.28元\.zip/);
  const zip = readZip(r.data);
  const names = Object.keys(zip);
  const xlsxName = names.find((n) => n.endsWith(".xlsx"));
  assert.equal(xlsxName, "报销明细_2026年8月.xlsx");
  assert.ok(Object.values(zip).every((e) => e.flags & 0x0800), "文件名要带 UTF-8 标记");
  const invoices = names.filter((n) => n.startsWith("发票/张三/"));
  assert.equal(invoices.length, 2, names.join("\n"));
  assert.ok(invoices.some((n) => /^发票\/张三\/2026-08-09_车费_45\.50元_1-\d\.png$/.test(n)));
  assert.ok(!names.some((n) => n.includes("快递费")), "未通过的单不能被导出");

  const wb = XLSX.read(zip[xlsxName].data, { type: "buffer" });
  assert.deepEqual(wb.SheetNames, ["汇总", "吴管理", "张三"]);
  const sum = XLSX.utils.sheet_to_json(wb.Sheets["汇总"], { header: 1 });
  assert.deepEqual(sum[0].slice(0, 3), ["报销人", "笔数", "金额"]);
  assert.deepEqual(sum[sum.length - 1].slice(0, 3), ["合计", 2, 1756.28]);
  const zs = XLSX.utils.sheet_to_json(wb.Sheets["张三"], { header: 1, raw: false });
  assert.deepEqual(zs[0], ["日期", "金额", "类别", "描述", "审批人", "发票文件"]);
  assert.equal(zs[1][0], "2026年8月9日");
  assert.equal(zs[1][2], "车费");
  assert.equal(zs[1][4], "吴管理");
  assert.equal(zs[zs.length - 1][0], "汇总");

  const tmp = path.join(DATA_DIR, "check.zip");
  fs.writeFileSync(tmp, r.data);
  const u = spawnSync("unzip", ["-t", tmp], { encoding: "utf8" });
  if (!u.error) assert.equal(u.status, 0, u.stdout + u.stderr);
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
  assert.equal(r.data.files, 2);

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
    const r = await apiCall("POST", "/claims", { token: T.wang, form: claimForm({ category: "其他", amount: amt, spentOn: "2026-09-01" }) });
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
