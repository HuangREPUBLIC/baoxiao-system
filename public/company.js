"use strict";
/**
 * 多公司（惠锦制衣 + 宝坻分部）的前端部分：当前公司、切换列表、新登录选公司页、公司标签、「提交到…」。
 *
 * 写法跟 app.js 一样（v 开头的函数返回一段 HTML，onclick 走 A.*）。这个文件在 app.js 之前加载，
 * 这里只定义函数和 COMPANY_ACTIONS（app.js 里并进 A），用到的 state / api / modal / render 等都是 app.js 的全局，调用时才取。
 *
 * - 当前公司：每个标签页用自己内存里的 state.company（同时开两个标签页各切各的，互不串）；
 *   localStorage bx_company 只是「这台设备上次用的」，下次启动、还没拿到 /me 时用。api() 每个请求都带 X-Company；
 *   服务端会核对，不属于（比如刚被移出）就落到他所属的第一个公司，/me 返回实际用的公司，这里跟着改。
 * - 只属于一个公司的人：这里的东西一概不显示，用起来跟以前一样。
 * - 新登录、属于多个公司：先显示「选择要进入的公司」（只列他被加入的公司），选完记住；
 *   没选就关了 App，下次打开接着选（bx_pick_company 记着）。
 *   已经登录着的老设备没记过公司，服务端直接落在惠锦制衣，不打扰。
 * - 系统推送的链接带 ?c=公司id，点开先切到那个公司（boot 里处理）。
 */
const COMPANY_KEY = "bx_company";
const PICK_KEY = "bx_pick_company";

const multiCompany = () => !!state.companies && state.companies.length > 1;
// 请求带的公司：这个标签页自己的当前公司；刚启动还没拿到 /me 时，用这台设备上次记住的
const companyId = () => state.company ? state.company.id : (lsGet(COMPANY_KEY) || "");
const companyHeader = () => { const c = companyId(); return c ? { "X-Company": c } : {}; };
// 另一个公司有未读通知或待批单：「我的」页签、「切换公司」那一行、电脑侧边栏上亮小红点，免得漏看
const otherCompanyAlert = () => multiCompany() && state.companies.some(c => c.id !== state.company.id && (c.unread || c.toApprove));

// /me 回来后记下服务端实际用的公司（sent 是这次请求带的公司）。不一样说明刚被移出那个公司：
// 提示一下，返回 true 让调用方重新加载页面
function applyCompany(r, sent) {
  const prev = (state.companies || []).find(c => c.id === sent);
  state.company = r.company; state.companies = r.companies || [];
  lsSet(COMPANY_KEY, r.company.id);
  if (!sent || sent === r.company.id) return false;
  toast(`你已不在${prev ? prev.short : "原来的公司"}，已切换到${r.company.short}`);
  return true;
}
// 换公司时把上一个公司的页面数据清掉，免得新公司的页面先闪一下旧数据
function resetCompanyData() {
  state.mine = state.notifs = state.claim = state.settlements = state.staffList = null;
  state.approvals = { tab: "pending", list: null };
  state.stats = { month: "", data: null, open: {} };
  state.lastExport = null;
}

/* ================= 界面 ================= */
const companyMark = c => `<span class="co-mark">${esc(c.short.charAt(0))}</span>`;
const companyMain = c => `<span class="co-main"><span class="co-short">${esc(c.short)}</span><span class="co-name">${esc(c.name)}</span></span>`;

// 「报销」「审批」「统计」标题下的当前公司标签，点了弹出切换列表（电脑上侧边栏顶部已经有，CSS 里藏起来）
function companyChipHtml() {
  if (!multiCompany() || ["home", "approve", "stats"].indexOf(route.v) < 0) return "";
  return `<button class="co-chip" onclick="A.pickCompany()" aria-label="当前公司 ${esc(state.company.short)}，点击切换">${esc(state.company.short)}${icon("down")}</button>`;
}
// 「记一笔」顶上：提交到哪个公司
function formCompanyHtml() {
  return multiCompany() ? `<div class="co-target">${icon("building")}<span>提交到 <b>${esc(state.company.short)}</b></span></div>` : "";
}
// 新登录、属于多个公司：先选一次
function vPickCompany() {
  return `<div class="login-page"><div class="login-inner">
    <div class="login-brand"><div class="login-logo">${APP_LOGO}</div>
      <h1 class="login-title">选择要进入的公司</h1><p class="co-pick-sub">以后可以在「我的」里切换</p></div>
    <div class="card">${state.companies.map(c => `<button class="co-item" onclick="A.chooseCompany('${c.id}')">
      ${companyMark(c)}${companyMain(c)}<span class="chev">${icon("chev")}</span></button>`).join("")}</div>
  </div></div>`;
}

/* ================= 事件（app.js 里并进 A） ================= */
const COMPANY_ACTIONS = {
  // 公司列表：当前的打勾，别的公司有待批 / 未读就写出来；点一下就切过去
  pickCompany() {
    if (!multiCompany()) return;
    const rows = state.companies.map(c => {
      const cur = c.id === state.company.id;
      const badge = cur ? "" : [c.toApprove ? c.toApprove + " 待批" : "", c.unread ? c.unread + " 条未读" : ""].filter(Boolean).join(" · ");
      return `<button class="co-item" onclick="A.switchCompany('${c.id}')"${cur ? ' aria-current="true"' : ""}>${companyMark(c)}${companyMain(c)}
        ${badge ? `<span class="co-badge">${esc(badge)}</span>` : ""}${cur ? `<span class="co-tick">${icon("check")}</span>` : ""}</button>`;
    }).join("");
    modal({ title: "切换公司", html: `<div class="co-list">${rows}</div>`, noOk: true, cancelText: "关闭" });
  },
  async switchCompany(id) {
    closeModal();
    const target = state.companies.find(c => c.id === id);
    if (!target || id === state.company.id) return;
    state.company = target; lsSet(COMPANY_KEY, id);
    resetCompanyData();
    let r;
    try { r = await api("GET", "/me"); }
    catch (e) { toast(errMsg(e, "切换失败")); return; }
    if (companyId() !== id) return;          // 等的时候又切了别的公司，听后面那次的
    applyMe(r, id);
    // 报销、审批、统计、我的、通知停在原地，重新加载新公司的；详情、记一笔、员工管理是上一个公司的，回首页
    if (TOP_VIEWS.indexOf(route.v) >= 0 || route.v === "notifs") setRoute(route.v); else go("home");
    toast("已切换到" + state.company.short);
  },
  async chooseCompany(id) {
    const target = state.companies.find(c => c.id === id);
    if (!target) return;
    state.company = target;
    let r;
    try { r = await api("GET", "/me"); }
    catch (e) { toast(errMsg(e, "进不去，请稍后再试")); return; }
    applyMe(r, id);
    lsSet(PICK_KEY, null);
    state.needPick = false;
    go("home");
  }
};
