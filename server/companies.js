"use strict";
/**
 * 多公司：惠锦制衣（惠锦制衣有限公司）+ 宝坻分部（天津锦利宝坻分部），同一个系统、同一个库，数据按公司打标记。
 *
 * - 一个人只有一个账号（手机号/密码/岗位），所有公司通用；user_companies 记他属于哪些公司，可以多个。
 *   管理员（role=admin）不用记，默认属于全部公司（以后加公司也自动算进去）。
 * - 当前公司：每台设备自己记，请求头 X-Company 带上来。服务端每个请求都重新判定（resolve）：
 *   属于这个公司就用它；没带、或者已经被移出去了，就落到他所属公司里排第一的（惠锦制衣排第一）。
 *   所以不管前端传什么，都看不到自己不属于的公司的数据。
 * - 每个公司一个审批人，存 settings 的 approver_id:<公司id>；任命的人在职且属于这个公司才算数，
 *   否则这个公司由管理员临时兼任（跟只有一个公司时的规则一样）。被移出公司时顺手取消他在这个公司的任命，
 *   以后再加回来也不会悄悄又变成审批人。
 * - 公司就这两家，写死在这里，不做「新增公司」界面；要加第三家就在 COMPANIES 里加一行（老数据默认归第一家）。
 */
const { db, tx, users, settings } = require("./db");

const COMPANIES = [
  { id: "hq", name: "惠锦制衣有限公司", short: "惠锦制衣" },
  { id: "bd", name: "天津锦利宝坻分部", short: "宝坻分部" }
];
const byId = (id) => COMPANIES.find((c) => c.id === id) || null;

/* ================= 建表 / 迁移（启动时自动做，重复跑没关系） ================= */
db.exec(`CREATE TABLE IF NOT EXISTS user_companies (
  user_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  PRIMARY KEY (user_id, company_id)
)`);
// 多公司上线前的单子、结清记录、通知都是惠锦制衣的：补列时默认值 'hq' 就把老数据全部归到惠锦制衣
for (const t of ["claims", "settlements", "notifications"]) {
  const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  if (!cols.includes("company_id")) {
    db.exec(`ALTER TABLE ${t} ADD COLUMN company_id TEXT NOT NULL DEFAULT 'hq'`);
    console.log(`[migrate] ${t} 增加 company_id 列，老数据归惠锦制衣`);
  }
}
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_claims_company ON claims(company_id, status);
  CREATE INDEX IF NOT EXISTS idx_settlements_company ON settlements(company_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_notif_company ON notifications(user_id, company_id, created_at);
`);
// 只做一次：在职员工先原样放进全部公司（以后由管理员慢慢分），老的审批人抄成惠锦制衣的审批人
// （老的 approver_id 留着不删：万一要回滚到多公司之前的版本，审批人不会丢）。
// 本系统还一个员工都没有时先不做（第一次启动还没从跟单系统搬人），等有人了再做
if (!settings.get("companies_migrated") && users.active().length) {
  tx(() => {
    const ins = db.prepare("INSERT OR IGNORE INTO user_companies(user_id, company_id) VALUES(?,?)");
    for (const u of users.active()) if (u.role !== "admin") for (const c of COMPANIES) ins.run(u.id, c.id);
    const old = settings.get("approver_id");
    if (old && !settings.get("approver_id:hq")) settings.set("approver_id:hq", old);
    settings.set("companies_migrated", "1");
  });
  console.log("[migrate] 多公司：在职员工已放进全部公司，原审批人改为惠锦制衣的审批人");
}

/* ================= 归属 ================= */
// 这个人属于的公司（按 COMPANIES 的顺序）。管理员属于全部
function companiesOf(u) {
  if (!u) return [];
  if (u.role === "admin") return COMPANIES.slice();
  const ids = new Set(db.prepare("SELECT company_id FROM user_companies WHERE user_id = ?").all(u.id).map((r) => r.company_id));
  return COMPANIES.filter((c) => ids.has(c.id));
}
const isMember = (u, cid) => companiesOf(u).some((c) => c.id === cid);

// 某个公司的在职员工（管理员每个公司都有），审批人候选名单、员工管理列表用
const membersOf = (cid) => db.prepare(`SELECT * FROM users WHERE deleted = 0
    AND (role = 'admin' OR id IN (SELECT user_id FROM user_companies WHERE company_id = ?)) ORDER BY created_at`).all(cid);

const join = (userId, cids) => {
  const ins = db.prepare("INSERT OR IGNORE INTO user_companies(user_id, company_id) VALUES(?,?)");
  for (const cid of cids) ins.run(userId, cid);
};
// 移出公司：他要是这个公司的审批人，任命一起取消（这个公司回到管理员兼任）
function leave(userId, cid) {
  db.prepare("DELETE FROM user_companies WHERE user_id = ? AND company_id = ?").run(userId, cid);
  if (settings.get(approverKey(cid)) === userId) setApprover(cid, "");
}
// 管理员编辑员工时整个替换：没勾的公司都移出
function setCompanies(userId, cids) {
  for (const c of COMPANIES) if (!cids.includes(c.id)) leave(userId, c.id);
  join(userId, cids);
}

/* ================= 每个公司一个审批人 ================= */
const approverKey = (cid) => "approver_id:" + cid;
function approver(cid) {
  const id = settings.get(approverKey(cid));
  if (!id) return null;
  const u = users.byId(id);
  return u && !u.deleted && isMember(u, cid) ? u : null;
}
const setApprover = (cid, id) => settings.set(approverKey(cid), String(id || ""));

/* ================= 当前公司 ================= */
// wanted 是请求头里的公司 id；属于就用它，否则落到他所属的第一个公司；一个都不属于返回 null
function resolve(u, wanted) {
  const list = companiesOf(u);
  return list.find((c) => c.id === wanted) || list[0] || null;
}

module.exports = { COMPANIES, byId, companiesOf, isMember, membersOf, join, leave, setCompanies, approver, setApprover, resolve };
