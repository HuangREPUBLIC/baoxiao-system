"use strict";
/**
 * 系统推送（Web Push）：App 没打开时也能弹手机/电脑的系统通知。做法跟计件跟踪 server/push.js 一致。
 *
 * 送达能力的边界（通道限制，不是代码能解决的）：
 *   - iOS：必须"添加到主屏幕"后从图标打开才收得到，Safari 普通标签页收不到
 *   - 微信内置浏览器：完全不支持
 *   - 国产安卓 ROM：支持程度参差，可能延迟或不送达
 * 所以页面里的红点/通知列表必须保留，推送是锦上添花不是替代品。
 */
const fs = require("fs");
const path = require("path");
const webpush = require("web-push");
const { db, uid, DATA_DIR } = require("./db");

// VAPID 密钥换了等于所有人的订阅全部作废，必须持久化
function loadKeys() {
  const p = path.join(DATA_DIR, ".vapid.json");
  try { return JSON.parse(fs.readFileSync(p, "utf8")); }
  catch (e) {
    const keys = webpush.generateVAPIDKeys();
    fs.writeFileSync(p, JSON.stringify(keys), { mode: 0o600 });
    console.log("[push] 已生成 VAPID 密钥");
    return keys;
  }
}
const KEYS = loadKeys();
webpush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:admin@glorytianjin.com", KEYS.publicKey, KEYS.privateKey);

const publicKey = () => KEYS.publicKey;

// 同一台设备关了又开，endpoint 是同一个，按 endpoint 覆盖
function saveSubscription(userId, sub, ua) {
  const endpoint = String((sub || {}).endpoint || "");
  const keys = (sub || {}).keys || {};
  if (!/^https:\/\//.test(endpoint) || !keys.p256dh || !keys.auth) return false;
  db.prepare(`INSERT INTO push_subscriptions(id,user_id,endpoint,p256dh,auth,ua,created_at,fail_count)
      VALUES(?,?,?,?,?,?,?,0)
      ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, p256dh=excluded.p256dh,
        auth=excluded.auth, ua=excluded.ua, fail_count=0`)
    .run(uid(), userId, endpoint, String(keys.p256dh), String(keys.auth), String(ua || "").slice(0, 200), Date.now());
  return true;
}
const removeSubscription = (endpoint) =>
  db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(String(endpoint || ""));

const MAX_FAIL = 3;
// 单条发送失败不抛错——推送只是提醒，不能连累主流程（单子已经存好了）
async function sendOne(row, payload) {
  const sub = { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } };
  try {
    await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 86400 });
    db.prepare("UPDATE push_subscriptions SET fail_count=0, last_ok_at=? WHERE endpoint=?").run(Date.now(), row.endpoint);
  } catch (e) {
    // 410/404：卸载了、清了数据或订阅过期，这个 endpoint 永远不会再通
    if (e && (e.statusCode === 410 || e.statusCode === 404)) return removeSubscription(row.endpoint);
    const n = (row.fail_count || 0) + 1;
    if (n >= MAX_FAIL) removeSubscription(row.endpoint);
    else db.prepare("UPDATE push_subscriptions SET fail_count=? WHERE endpoint=?").run(n, row.endpoint);
  }
}

/**
 * 给若干用户的所有设备推送。payload: { title, body, url, tag }
 * 调用方不用 await：失败已在内部咽掉。测试环境不真的发（没有真实的推送服务）。
 */
async function sendToUsers(userIds, payload) {
  if (process.env.NODE_ENV === "test") return;
  try {
    const ids = [...new Set((userIds || []).filter(Boolean))];
    if (!ids.length) return;
    const rows = ids.flatMap((id) => db.prepare("SELECT * FROM push_subscriptions WHERE user_id = ?").all(id));
    await Promise.all(rows.map((r) => sendOne(r, payload)));
  } catch (e) { console.error("[push] 发送失败", e); }
}

module.exports = { publicKey, saveSubscription, removeSubscription, sendToUsers };
