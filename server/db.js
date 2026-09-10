"use strict";
/**
 * 数据层：Node 内置的 node:sqlite（跟「跟单系统」同一套做法，不需要装数据库服务）。
 *
 * - 报销数据：DATA_DIR/baoxiao.db（本系统自己的库，启动时自动建表）。
 * - 员工账号：直接读「跟单系统」的库（GENDAN_DB，指向 daka-system/data/daka.db），
 *   只读打开——手机号、密码、岗位都跟跟单系统完全一致；员工的增删改、改密码仍在跟单系统里做，
 *   这里绝不写那个库，避免跟跟单系统抢写锁。
 * - 测试环境（NODE_ENV=test）：在 DATA_DIR 里造一个同结构的假跟单库，种几个测试账号。
 *
 * 发票图片存磁盘 DATA_DIR/bx_files/<报销单id>/<文件id>.<后缀>，库里只记文件清单。
 * 报销单「已报销」结清后，记录和图片一起删掉，不长期占空间。
 */
const { DatabaseSync } = require("node:sqlite");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, "..", "data");
const FILE_DIR = path.join(DATA_DIR, "bx_files");
const TMP_DIR = path.join(DATA_DIR, "bx_tmp");
fs.mkdirSync(FILE_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

const uid = () => crypto.randomBytes(9).toString("base64url");

/* ================= 本系统的库 ================= */
const db = new DatabaseSync(path.join(DATA_DIR, "baoxiao.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  -- amount_cents 用整数「分」存金额，避免浮点误差；spent_on 存 "YYYY-MM-DD"，不受时区影响。
  -- files 是 JSON 数组 [{id, name, type, size}]。user_name/approver_name 是提交时的姓名快照，
  -- 跟单系统里这个人以后被删了，报销单上照样显示得出名字。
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
    decided_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_claims_user ON claims(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_claims_approver ON claims(approver_id, status);
  CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status);

  -- 结清记录：报销单删掉后只留一行汇总（谁结的、给谁、几笔、多少钱），方便以后查"那笔钱报了没有"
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
`);

// 事务包一层：出错回滚，结清（删多条单子+写结清记录）要么全成功要么全不动
function tx(fn) {
  db.exec("BEGIN");
  try { const r = fn(); db.exec("COMMIT"); return r; }
  catch (e) { db.exec("ROLLBACK"); throw e; }
}

/* ================= 跟单系统的库（员工账号，只读） ================= */
function openGendan() {
  if (process.env.NODE_ENV === "test") {
    // 测试：造一个跟跟单系统 users/settings 同结构的库
    const p = path.join(DATA_DIR, "gendan_test.db");
    const w = new DatabaseSync(p);
    w.exec(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL,
        password_hash TEXT NOT NULL, role TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const hash = bcrypt.hashSync("123456", 4);
    const seed = [
      ["u_admin", "吴管理", "13800000000", "admin", 0],
      ["u_zhang", "张三", "13800000001", "sales", 0],
      ["u_li", "李四", "13800000002", "r_boss", 0],
      ["u_wang", "王五", "13800000003", "follower", 0],
      ["u_gone", "已离职", "13800000009", "sales", 1]
    ];
    for (const [id, name, phone, role, deleted] of seed) {
      w.prepare("INSERT OR IGNORE INTO users VALUES(?,?,?,?,?,?,?)").run(id, name, phone, hash, role, deleted, Date.now());
    }
    w.prepare("INSERT OR IGNORE INTO settings VALUES('roles', ?)").run(JSON.stringify([
      { k: "sales", label: "业务员", template: "sales" },
      { k: "follower", label: "下厂员", template: "follower" },
      { k: "r_boss", label: "业务主管", template: "supervisor" }
    ]));
    w.close();
    return new DatabaseSync(p, { readOnly: true });
  }
  const p = process.env.GENDAN_DB || path.resolve(__dirname, "..", "..", "daka-system", "data", "daka.db");
  if (!fs.existsSync(p)) {
    throw new Error(`找不到跟单系统的数据库 ${p} —— 请在 .env 里把 GENDAN_DB 设成 daka-system/data/daka.db 的完整路径`);
  }
  console.log(`[db] 员工账号读自跟单系统：${p}（只读）`);
  return new DatabaseSync(p, { readOnly: true });
}
const gendan = openGendan();
gendan.exec("PRAGMA busy_timeout = 5000");

const gendanRoles = () => {
  const row = gendan.prepare("SELECT value FROM settings WHERE key = 'roles'").get();
  try { return row ? JSON.parse(row.value) : []; } catch (e) { return []; }
};
const users = {
  byId: (id) => gendan.prepare("SELECT * FROM users WHERE id = ?").get(id),
  byPhone: (phone) => gendan.prepare("SELECT * FROM users WHERE phone = ? AND deleted = 0").get(String(phone || "").trim()),
  active: () => gendan.prepare("SELECT id, name, role FROM users WHERE deleted = 0 ORDER BY created_at").all(),
  roles: gendanRoles
};

/* ================= 定期清理 =================
 * 通知只是提醒，不需要永久保存：已读的留 30 天，未读的最多留 90 天。
 * 上传中途断掉留下的临时文件，超过 1 天就删。 */
function cleanup() {
  const day = 86400000, now = Date.now();
  db.prepare("DELETE FROM notifications WHERE (read_at IS NOT NULL AND created_at < ?) OR created_at < ?")
    .run(now - 30 * day, now - 90 * day);
  for (const f of fs.readdirSync(TMP_DIR)) {
    const p = path.join(TMP_DIR, f);
    try { if (fs.statSync(p).mtimeMs < now - day) fs.rmSync(p, { force: true }); } catch (e) { }
  }
}
cleanup();
setInterval(cleanup, 6 * 3600 * 1000).unref();

module.exports = { db, tx, uid, users, DATA_DIR, FILE_DIR, TMP_DIR };
