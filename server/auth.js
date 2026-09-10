"use strict";
/**
 * 登录鉴权：账号是「跟单系统」的 users 表（同一批人、同一个手机号+密码），
 * 本服务自己签发/校验 JWT，密钥单独存 .jwt_secret_baoxiao，跟跟单/计件系统互不影响。
 * token 不过期，跟另外两个系统一致：只有主动退出或账号在跟单系统里被删才需要重新登录。
 */
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { users, DATA_DIR } = require("./db");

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

const verifyPassword = (pw, hash) => bcrypt.compareSync(String(pw), hash);
const signToken = (user) => jwt.sign({ id: user.id }, SECRET);

/* 岗位：沿用跟单系统的定义。admin 是管理员；其余岗位看 settings.roles 里的 template，
 * supervisor（技术主管/业务主管这类）算"主管"。管理员和主管能看全员的报销统计并结清。 */
const roleOf = (u) => users.roles().find((r) => r.k === (u && u.role));
const isAdmin = (u) => !!u && u.role === "admin";
const isManager = (u) => isAdmin(u) || ((roleOf(u) || {}).template === "supervisor");
const roleLabel = (u) => (isAdmin(u) ? "管理员" : ((roleOf(u) || {}).label || (u && u.role) || ""));

const userPublic = (u) => ({ id: u.id, name: u.name, phone: u.phone, role: u.role,
  roleLabel: roleLabel(u), isManager: isManager(u) });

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
 * 只有有权看这张报销单的人才拿得到。12 小时后失效，重新打开页面会拿到新的。 */
const FILE_URL_TTL = 12 * 3600 * 1000;
const sigOf = (claimId, fileId, exp) =>
  crypto.createHmac("sha256", SECRET).update(`${claimId}/${fileId}/${exp}`).digest("base64url").slice(0, 32);
function signedFileUrl(claimId, fileId) {
  const exp = Date.now() + FILE_URL_TTL;
  return `/api/files/${claimId}/${fileId}?exp=${exp}&sig=${sigOf(claimId, fileId, exp)}`;
}
function verifyFileSig(claimId, fileId, exp, sig) {
  if (!exp || Number(exp) < Date.now() || typeof sig !== "string") return false;
  const want = Buffer.from(sigOf(claimId, fileId, exp));
  const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

module.exports = {
  verifyPassword, signToken, userPublic, authRequired,
  isAdmin, isManager, signedFileUrl, verifyFileSig
};
