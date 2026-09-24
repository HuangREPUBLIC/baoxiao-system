"use strict";
/**
 * 数据层：Node 内置的 node:sqlite（跟「跟单系统」同一套做法，不需要装数据库服务）。
 *
 * - 报销数据：DATA_DIR/baoxiao.db（本系统自己的库，启动时自动建表/迁移）。
 * - 员工账号：2026-09 起本系统自己维护（users 表，在同一个 baoxiao.db 里），不再跟跟单系统共用库；
 *   管理员和审批人在「我的 → 新增员工」里加人，手机号/密码/岗位从此在这里改，改跟单系统不影响这边。
 *   老账号（切换前就存在的员工）第一次启动时会从跟单系统的库原样搬一份过来（密码哈希照抄，不用重设密码），
 *   搬完之后就再也不碰那个库了——所以 GENDAN_DB 只在这一次迁移时用得上，迁完可以从 .env 里删掉。
 * - 测试环境（NODE_ENV=test）：直接在 users 表里种几个测试账号，不用再造假的跟单库。
 *
 * 发票图片存磁盘 DATA_DIR/bx_files/<报销单id>/<文件id>.<后缀>，库里只记文件清单。
 * 选完图片就先逐张传到 bx_tmp（uploads 表记着是谁传的），提交报销时才挪进报销单目录；一天没被认领就清掉。
 * 确认「已报销」后先标记为已报销，再由操作的人决定要不要把记录和图片删掉（删了就不占空间）。
 * settings 表存本系统自己的设置：管理员任命的审批人 approver_id、员工岗位定义 roles。
 */
const { DatabaseSync } = require("node:sqlite");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, "..", "data");
const FILE_DIR = path.join(DATA_DIR, "bx_files");
const TMP_DIR = path.join(DATA_DIR, "bx_tmp");
for (const d of [FILE_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });

const uid = () => crypto.randomBytes(9).toString("base64url");

/* ================= 本系统的库 ================= */
const db = new DatabaseSync(path.join(DATA_DIR, "baoxiao.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  -- amount_cents 用整数「分」存金额，避免浮点误差；spent_on 存 "YYYY-MM-DD"，不受时区影响。
  -- files 是 JSON 数组 [{id, name, type, size}]。user_name/approver_name 是提交时的姓名快照，
  -- 跟单系统里这个人以后被删了，报销单上照样显示得出名字。
  -- status：pending 待审批 / approved 已通过 / rejected 已驳回 / settled 已报销（选择了保留记录）
  -- updated_at 是版本号：修改、审批、驳回、报销都会变；审批和报销时拿它核对"你看到的就是现在的"。
  CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    user_name TEXT NOT NULL,
    approver_id TEXT NOT NULL,
    approver_name TEXT NOT NULL,
    category TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    spent_on TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    files TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending',
    reject_reason TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    updated_at INTEGER,
    settled_at INTEGER,
    settlement_id TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_claims_user ON claims(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_claims_approver ON claims(approver_id, status);
  CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status);

  -- 结清记录：一次「已报销」一行（谁确认的、给谁、几笔、多少钱）。记录删掉之后也留着这一行
  CREATE TABLE IF NOT EXISTS settlements (
    id TEXT PRIMARY KEY,
    settled_by TEXT NOT NULL,
    settled_by_name TEXT NOT NULL,
    payees TEXT NOT NULL,
    claim_count INTEGER NOT NULL,
    amount_cents INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    claim_id TEXT,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at);

  -- 系统推送订阅：一台设备(浏览器)一行，endpoint 天然唯一，重复开关只覆盖不攒行
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    ua TEXT,
    created_at INTEGER NOT NULL,
    last_ok_at INTEGER,
    fail_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);

  -- 已上传、还没挂到报销单上的发票文件（文件在 bx_tmp/<id>）
  CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  -- 系统设置：目前只有 approver_id（管理员任命的审批人，空 = 还没任命）
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

// 迁移：第一版上线时 claims 还没有这几列（老库 CREATE TABLE IF NOT EXISTS 不会补列）
const claimCols = db.prepare("PRAGMA table_info(claims)").all().map((c) => c.name);
for (const [col, type] of [["updated_at", "INTEGER"], ["settled_at", "INTEGER"], ["settlement_id", "TEXT"]]) {
  if (!claimCols.includes(col)) {
    db.exec(`ALTER TABLE claims ADD COLUMN ${col} ${type}`);
    console.log(`[migrate] claims 增加 ${col} 列`);
  }
}
db.exec("UPDATE claims SET updated_at = COALESCE(decided_at, created_at) WHERE updated_at IS NULL");
db.exec("CREATE INDEX IF NOT EXISTS idx_claims_settlement ON claims(settlement_id)");

// 报销单上的发票清单（files 列是 JSON），接口和导出共用
const filesOf = (r) => { try { return JSON.parse(r.files || "[]"); } catch (e) { return []; } };

// 事务包一层：出错回滚，报销（改多条单子+写结清记录）要么全成功要么全不动
function tx(fn) {
  db.exec("BEGIN");
  try { const r = fn(); db.exec("COMMIT"); return r; }
  catch (e) { db.exec("ROLLBACK"); throw e; }
}

const settings = {
  get: (k) => { const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(k); return r ? r.value : ""; },
  set: (k, v) => db.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(k, String(v == null ? "" : v))
};

/* ================= 员工账号（本系统自己的表） ================= */
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone);
`);

const insertUser = (u) => db.prepare("INSERT OR IGNORE INTO users(id,name,phone,password_hash,role,deleted,created_at) VALUES(?,?,?,?,?,?,?)")
  .run(u.id, u.name, u.phone, u.password_hash, u.role, u.deleted, u.created_at);

function seedTestUsers() {
  const hash = bcrypt.hashSync("123456", 4);
  const seed = [
    ["u_admin", "吴管理", "13800000000", "admin", 0],
    ["u_zhang", "张三", "13800000001", "sales", 0],
    ["u_li", "李四", "13800000002", "r_boss", 0],
    ["u_wang", "王五", "13800000003", "follower", 0],
    ["u_gone", "已离职", "13800000009", "sales", 1]
  ];
  for (const [id, name, phone, role, deleted] of seed) insertUser({ id, name, phone, password_hash: hash, role, deleted, created_at: Date.now() });
  settings.set("roles", JSON.stringify([
    { k: "sales", label: "业务员", template: "sales" },
    { k: "follower", label: "下厂员", template: "follower" },
    { k: "r_boss", label: "业务主管", template: "supervisor" }
  ]));
}

// 一次性迁移：users 表还空着（老版本升级上来）就把跟单系统当时的员工原样搬一份过来，
// 账号 id、密码哈希都照抄，老账号密码不用重设。搬完之后 GENDAN_DB 就再也用不上了。
function migrateFromGendanIfNeeded() {
  if (db.prepare("SELECT COUNT(*) c FROM users").get().c > 0) return;
  if (process.env.NODE_ENV === "test") { seedTestUsers(); return; }
  const p = process.env.GENDAN_DB || path.resolve(__dirname, "..", "..", "daka-system", "data", "daka.db");
  if (!fs.existsSync(p)) {
    console.log("[migrate] 没找到跟单系统的库，本系统目前没有员工，请到「我的 → 新增员工」加第一个管理员账号");
    return;
  }
  const g = new DatabaseSync(p, { readOnly: true });
  try {
    const rows = g.prepare("SELECT id, name, phone, password_hash, role, deleted, created_at FROM users").all();
    const rolesRow = g.prepare("SELECT value FROM settings WHERE key = 'roles'").get();
    tx(() => {
      for (const r of rows) insertUser(r);
      if (rolesRow) settings.set("roles", rolesRow.value);
    });
    console.log(`[migrate] 已从跟单系统导入 ${rows.length} 个员工账号，以后本系统自己管理员工，不再读跟单系统的库`);
  } finally {
    g.close();
  }
}
migrateFromGendanIfNeeded();

const rolesOf = () => {
  const v = settings.get("roles");
  try { return v ? JSON.parse(v) : []; } catch (e) { return []; }
};
const users = {
  byId: (id) => db.prepare("SELECT * FROM users WHERE id = ?").get(id),
  byPhone: (phone) => db.prepare("SELECT * FROM users WHERE phone = ? AND deleted = 0").get(String(phone || "").trim()),
  active: () => db.prepare("SELECT id, name, role FROM users WHERE deleted = 0 ORDER BY created_at").all(),
  // 员工管理列表：在职、离职的都要看得到（管理员/审批人在「我的 → 员工管理」里点开）
  all: () => db.prepare("SELECT id, name, phone, role, deleted, created_at FROM users ORDER BY deleted ASC, created_at ASC").all(),
  roles: rolesOf,
  // 新增员工：管理员和审批人在「我的」里加人，密码哈希在调用前算好传进来
  create: ({ name, phone, password_hash, role }) => {
    const id = uid();
    insertUser({ id, name, phone, password_hash, role, deleted: 0, created_at: Date.now() });
    return users.byId(id);
  },
  // 编辑员工：改资料、改岗位，密码留空就是不改；在职/离职不在这里改，走下面的 remove
  update: (id, { name, phone, role, password_hash }) => {
    db.prepare("UPDATE users SET name=?, phone=?, role=?, password_hash=COALESCE(?, password_hash) WHERE id=?")
      .run(name, phone, role, password_hash || null, id);
    return users.byId(id);
  },
  // 删除员工：不是真删行，标记离职——报销记录上还是照样显示得出名字
  remove: (id) => { db.prepare("UPDATE users SET deleted = 1 WHERE id = ?").run(id); return users.byId(id); },
  // 改自己的密码：本系统自己管账号了，不用再去跟单系统改
  setPassword: (id, password_hash) => db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(password_hash, id)
};

/* ================= 定期清理 =================
 * 通知只是提醒：已读的留 30 天，未读的最多留 90 天。传上来却没提交（或中途断掉）的临时文件超过 1 天就删。 */
function cleanup() {
  const day = 86400000, now = Date.now();
  db.prepare("DELETE FROM notifications WHERE (read_at IS NOT NULL AND created_at < ?) OR created_at < ?")
    .run(now - 30 * day, now - 90 * day);
  db.prepare("DELETE FROM uploads WHERE created_at < ?").run(now - day);
  for (const f of fs.readdirSync(TMP_DIR)) {
    const p = path.join(TMP_DIR, f);
    try { if (fs.statSync(p).mtimeMs < now - day) fs.rmSync(p, { recursive: true, force: true }); } catch (e) { }
  }
}
cleanup();
setInterval(cleanup, 6 * 3600 * 1000).unref();

module.exports = { db, tx, uid, users, settings, filesOf, DATA_DIR, FILE_DIR, TMP_DIR };
