"use strict";
/**
 * 员工管理（管理员 + 当前公司的审批人），在「我的 → 员工管理」。从 routes.js 拆出来，routes.js 里 router.use 挂上。
 *
 * 本系统自己维护员工账号，不再共用跟单系统的库；手机号、岗位都在这里填/改，密码新增时默认 123456
 * （员工自己登录后在「我的 → 修改密码」改）。岗位只能从已有的定义里选。
 *
 * 多公司（companies.js）：一个人一个账号，所有公司通用，user_companies 记他属于哪些公司。
 *   - 列表只有当前公司的人（管理员属于全部公司，每个公司都列着）。
 *   - 管理员新增/编辑时可以勾「所属公司」（companies，不传就是当前公司）；不是管理员岗位的至少勾一个。
 *     每个公司还能选身份：正常 / 只查看（companies 里写 { id, viewer: true }，只写公司 id 就是正常）。
 *     审批人没有这一项：加的人只进本公司，编辑保存时保证这个人还在本公司。
 *   - 手机号已经是别的公司的在职员工：不报重复，直接把他加入本公司（管理员勾了哪些就加哪些），
 *     姓名、岗位、密码都不动，沿用原来的账号。已经在本公司了才报重复。
 *   - 删除 = 移出本公司；一个公司都不剩了才标记离职（不是真删这行，报销记录上照样显示得出名字）。
 *     管理员账号本来就属于全部公司，删除管理员 = 直接离职。不能删自己。
 *   - 只有管理员能动管理员账号：审批人不能编辑/删除管理员，也不能把人（包括自己）设成管理员——
 *     不然分公司的审批人把自己改成管理员，就能看到所有公司的数据。
 *   - 账号（姓名、手机号、岗位、密码）是所有公司通用的：这个人还属于别的公司（编辑的人不是那边的审批人）时，
 *     只有管理员能改。不然宝坻的审批人能把惠锦制衣的人拉进宝坻、改掉他的密码顶替登录，
 *     或者把自己改成主管去看惠锦制衣的审批。审批人对这种人只能「移出本公司」。
 */
const express = require("express");
const { tx, users } = require("./db");
const A = require("./auth");
const C = require("./companies");

const router = express.Router();

const bad = (msg, status) => Object.assign(new Error(msg), { status: status || 400 });
const PHONE_RE = /^1[3-9]\d{9}$/;
const DEFAULT_PASSWORD = "123456";

// 管理员，或当前公司的审批人
const staffManagerRequired = (req, res, next) => (A.isAdmin(req.user) || A.isApprover(req.user, req.company.id))
  ? next() : res.status(403).json({ error: "只有管理员和审批人可以管理员工" });

const staffPublic = (u) => ({ id: u.id, name: u.name, phone: u.phone, role: u.role, roleLabel: A.roleLabel(u),
  companyIds: C.companiesOf(u).map((c) => c.id), viewerIds: C.viewerIdsOf(u) });

// 能不能改这个人的账号：管理员都能；审批人只能改「只属于自己当审批人的公司」的人（管理员账号属于全部公司，自然改不了）
const canEditAccount = (u, t) => A.isAdmin(u) || C.companiesOf(t).every((c) => A.isApprover(u, c.id));

// 当前公司里的在职员工，别的公司的、离职的一律当作不存在；审批人碰到管理员账号直接拒绝
function staffTarget(req) {
  const t = users.byId(req.params.id);
  if (!t || t.deleted || !C.isMember(t, req.company.id)) throw bad("这个员工不存在", 404);
  if (t.role === "admin" && !A.isAdmin(req.user)) throw bad("只有管理员能修改管理员账号", 403);
  return t;
}

// 新增和编辑共用：姓名、手机号、岗位（手机号查重放在调用方，新增时撞了号要走「加入本公司」）
function parseStaffBody(body, byAdmin) {
  const b = body || {};
  const name = String(b.name || "").trim().slice(0, 40);
  const phone = String(b.phone || "").trim();
  const role = String(b.role || "").trim();
  if (!name) throw bad("请填写姓名");
  if (!PHONE_RE.test(phone)) throw bad("手机号格式不对");
  if (role === "admin" ? !byAdmin : !users.roles().some((r) => r.k === role)) throw bad(role === "admin" ? "只有管理员能设置管理员岗位" : "请选择岗位");
  return { name, phone, role };
}
// 所属公司和身份，返回 [{ id, viewer }]：只有管理员能勾、能设「只查看」；不传就是当前公司、正常身份
// （编辑时不传 = 不改原来的归属和身份，只保证还在本公司）；不是管理员岗位的至少勾一个
function parseCompanies(req, role) {
  const v = (req.body || {}).companies;
  if (!A.isAdmin(req.user) || v === undefined) return [{ id: req.company.id, viewer: false }];
  const want = new Map((Array.isArray(v) ? v : []).map((x) => x && typeof x === "object" ? [String(x.id), !!x.viewer] : [String(x), false]));
  const list = C.COMPANIES.filter((c) => want.has(c.id)).map((c) => ({ id: c.id, viewer: want.get(c.id) }));
  if (!list.length && role !== "admin") throw bad("请至少勾选一个所属公司");
  return list;
}

router.get("/staff", A.authRequired, staffManagerRequired, (req, res) => {
  const canAssign = A.isAdmin(req.user);
  res.json({
    roles: users.roles(), canAssign,
    companies: canAssign ? C.COMPANIES : [],
    // canEdit：前端据此决定给不给「编辑」（「删除 = 移出本公司」谁都给）
    list: C.membersOf(req.company.id).map((u) => Object.assign(staffPublic(u), { canEdit: canEditAccount(req.user, u) }))
  });
});

router.post("/staff", A.authRequired, staffManagerRequired, (req, res) => {
  const f = parseStaffBody(req.body, A.isAdmin(req.user));
  const cids = parseCompanies(req, f.role);
  const dup = users.byPhone(f.phone);
  if (dup) {
    if (cids.every((e) => C.isMember(dup, e.id))) throw bad("这个手机号已经是本公司员工了");
    C.join(dup.id, cids);
    return res.json({ user: staffPublic(dup), joined: true });
  }
  const u = users.create(Object.assign(f, { password_hash: A.hashPassword(DEFAULT_PASSWORD) }));
  C.join(u.id, cids);
  res.json({ user: staffPublic(u) });
});

router.put("/staff/:id", A.authRequired, staffManagerRequired, (req, res) => {
  const target = staffTarget(req);
  if (!canEditAccount(req.user, target)) throw bad("他也在别的公司，账号只有管理员能改", 403);
  const f = parseStaffBody(req.body, A.isAdmin(req.user));
  const dup = users.byPhone(f.phone);
  if (dup && dup.id !== target.id) throw bad("这个手机号已经是别的员工了");
  const password = String((req.body || {}).password || "");
  if (password && password.length < 6) throw bad("密码至少 6 位");
  const cids = parseCompanies(req, f.role);
  const replace = A.isAdmin(req.user) && (req.body || {}).companies !== undefined;
  const u = tx(() => {
    const x = users.update(target.id, Object.assign(f, { password_hash: password ? A.hashPassword(password) : null }));
    if (replace) C.setCompanies(x.id, cids); else C.join(x.id, cids);
    return x;
  });
  res.json({ user: staffPublic(u) });
});

// 移出本公司；一个公司都不剩（或者是管理员账号）就标记离职，账号停用
router.delete("/staff/:id", A.authRequired, staffManagerRequired, (req, res) => {
  const target = staffTarget(req);
  if (target.id === req.user.id) throw bad("不能删除自己");
  if (target.role !== "admin") C.leave(target.id, req.company.id);
  const left = target.role === "admin" || !C.companiesOf(target).length;
  if (left) users.remove(target.id);
  res.json({ user: staffPublic(users.byId(target.id)), deactivated: left });
});

module.exports = router;
