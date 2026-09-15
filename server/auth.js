"use strict";
/**
 * 登录鉴权：账号是本系统自己的 users 表（管理员/审批人在「我的 → 新增员工」里加人）。
 * 本服务自己签发/校验 JWT，密钥单独存 .jwt_secret_baoxiao，跟跟单/计件系统互不影响。
 * token 不过期：只有主动退出或账号在本系统里被删才需要重新登录。
 */
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { users, settings, DATA_DIR } = require("./db");

function loadSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const p = path.join(DATA_DIR, ".jwt_secret_baoxiao");
  try { return fs.readFileSync(p, "utf8"); }
  catch (e) {
    const s = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(p, s, { mode: 0o600 });
    return s;
  }
}
const SECRET = loadSecret();

// 查无此人时也拿一个假哈希跑一遍 bcrypt，响应时间跟"密码错"一样，没法靠计时试出哪些手机号是员工
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(12).toString("hex"), 10);
// 用异步比较：bcrypt 一次几十毫秒，同步版在有人狂试密码时会卡住整个服务
const verifyPassword = (pw, hash) => bcrypt.compare(String(pw), hash || DUMMY_HASH);
// 新增员工时算密码哈希，用同步版就够了——只有管理员/审批人加人的时候才跑一次，不在登录热路径上
const hashPassword = (pw) => bcrypt.hashSync(String(pw), 10);
const signToken = (user) => jwt.sign({ id: user.id }, SECRET);
const hmac = (s) => crypto.createHmac("sha256", SECRET).update(String(s)).digest("base64url");

/* 岗位：admin 是管理员，其余岗位的名字/模板在 settings.roles 里（当初从跟单系统搬过来的那份定义）。 */
const roleOf = (u) => users.roles().find((r) => r.k === (u && u.role));
const isAdmin = (u) => !!u && u.role === "admin";
const roleLabel = (u) => (isAdmin(u) ? "管理员" : ((roleOf(u) || {}).label || (u && u.role) || ""));

/* 审批人：全公司只有一个，由管理员在「我的 → 审批人」里任命（存在本系统的 settings 表）。
 * 只有这个人能审批、确认已报销、删记录；管理员也看得到审批和统计两个页面，但只能看不能操作。
 * 还没任命、或被任命的人在跟单系统里被删了时，管理员暂时兼任，不会出现「没人能批」的空档。 */
const APPROVER_KEY = "approver_id";
function approver() {
  const id = settings.get(APPROVER_KEY);
  if (!id) return null;
  const u = users.byId(id);
  return u && !u.deleted ? u : null;
}
const setApprover = (id) => settings.set(APPROVER_KEY, String(id || ""));
const isApprover = (u) => {
  if (!u) return false;
  const a = approver();
  return a ? u.id === a.id : isAdmin(u);
};
// 主管：跟单系统里岗位模板是"主管权限"的都算（业务主管、技术主管，以后新增的主管岗位也自动算上），
// 认模板不认岗位名字——岗位管理里选了"主管权限"模板就算数，改名字不用改这里。
const isSupervisor = (u) => (roleOf(u) || {}).template === "supervisor";
// 审批页/统计页的可见范围：审批人（能操作）+ 管理员 + 主管（只读，不能审批/确认报销/删记录）
const canViewApprovals = (u) => isApprover(u) || isAdmin(u) || isSupervisor(u);

const userPublic = (u) => ({ id: u.id, name: u.name, phone: u.phone, role: u.role,
  roleLabel: roleLabel(u), isAdmin: isAdmin(u), isSupervisor: isSupervisor(u), isApprover: isApprover(u) });

function authRequired(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: "未登录" });
  let payload;
  try { payload = jwt.verify(token, SECRET); }
  catch (e) { return res.status(401).json({ error: "登录已失效，请重新登录" }); }
  const u = users.byId(payload.id);
  if (!u || u.deleted) return res.status(401).json({ error: "账号不存在或已被删除" });
  req.user = u;
  next();
}

/* 发票图片链接签名：<img src> 带不上 Authorization 头，所以接口返回带签名的地址，
 * 只有有权看这张报销单的人才拿得到。
 * 过期时间取整到 6 小时的边界：同一时段里同一张图的地址不变，浏览器缓存才能命中，
 * 不会每刷新一次就把所有发票原图重新下载一遍（费手机流量）。实际有效期 12~18 小时。 */
const URL_WINDOW = 6 * 3600 * 1000, URL_TTL = 12 * 3600 * 1000;
const sigOf = (claimId, fileId, exp) => hmac(`file/${claimId}/${fileId}/${exp}`).slice(0, 32);
function signedFileUrl(claimId, fileId) {
  const exp = Math.ceil((Date.now() + URL_TTL) / URL_WINDOW) * URL_WINDOW;
  return `/api/files/${claimId}/${fileId}?exp=${exp}&sig=${sigOf(claimId, fileId, exp)}`;
}
function verifyFileSig(claimId, fileId, exp, sig) {
  const e = Number(exp);
  if (!Number.isFinite(e) || e < Date.now() || typeof sig !== "string") return false;
  const want = Buffer.from(sigOf(claimId, fileId, e));
  const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

module.exports = {
  verifyPassword, hashPassword, signToken, hmac, userPublic, authRequired, roleLabel,
  isAdmin, isSupervisor, isApprover, canViewApprovals, approver, setApprover, signedFileUrl, verifyFileSig
};
