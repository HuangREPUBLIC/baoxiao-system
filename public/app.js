"use strict";
/**
 * 费用报销 — 手机网页 / 电脑网页 / 装到主屏的 PWA 共用这一套前端。
 *
 * 写法跟「跟单系统」「计件跟踪」保持一致：无构建步骤的原生 JS，全局 state 存数据，
 * go(view,id) 切页，A.* 是所有 onclick 的命名空间，v 开头的函数返回一段 HTML 字符串。
 * 权限以服务端为准，这里只负责隐藏没权限的入口。
 * 登录：手机号 + 密码，账号是本系统自己的（管理员/审批人在「我的 → 新增员工」里加）；token 存 localStorage，不过期。
 * 为了照顾老手机内核，不用可选链 ?. 和 ?? 这类新语法。
 */

/* ================= 常量 ================= */
const TOKEN_KEY = "bx_token";
const PUSH_TIP_KEY = "bx_push_tip_off";
const COMPANY_NAME = "天津锦利国际贸易有限公司";
const APP_NAME = "费用报销";

// 类别和它的固定颜色：列表图标、统计彩条、图例都用这一个颜色，前后对得上
const CATEGORIES = [
  { k: "车费", c: "#2563EB", ic: "car" },
  { k: "快递费", c: "#E8740F", ic: "box" },
  { k: "机器配件", c: "#0F9488", ic: "gear" },
  { k: "电费", c: "#C99A06", ic: "bolt" },
  { k: "餐费", c: "#DB3F74", ic: "bowl" },
  { k: "办公用品", c: "#7657D1", ic: "pen" },
  { k: "其他", c: "#64748B", ic: "dots" }
];
const STATUS = { pending: ["待审批", "warn"], approved: ["已通过", "ok"], rejected: ["已驳回", "off"], settled: ["已报销", "done"] };
const OK_TYPES = /^(image\/(jpeg|png|webp|gif|heic|heif)|application\/pdf)$/;

const lsGet = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { } };

/* ================= 状态 ================= */
let state = {
  token: lsGet(TOKEN_KEY),
  // canView：看得到审批/统计（审批人 + 管理员 + 主管）；canAct：能真的审批、确认已报销（只有审批人）
  me: null, counts: { toApprove: 0, unread: 0 }, canView: false, canAct: false, approver: null,
  mine: null, mineFilter: "all",
  approvals: { tab: "pending", list: null },
  stats: { month: "", data: null, open: {} }, settlements: null,
  claim: null,
  form: null, approvers: null, lastApproverId: "", approversAt: 0,
  notifs: null, pushOn: false,
  lastExport: null, staffList: null
};
const TOP_VIEWS = ["home", "approve", "stats", "mine"];
// 当前审批人的名字（管理员还没任命时由管理员自己审批）
const approverName = () => (state.approver ? state.approver.name : "管理员");
let route = { v: "home", id: null };
let backStack = [];           // 子页面（记一笔/详情/通知）的返回栈
let showWelcome = false;
let modalState = null;
let lightbox = null;
let deferredInstall = null;
let pollTimer = null;

const isMobileDevice = () => /iPhone|iPad|iPod|Android|Mobile|HarmonyOS/i.test(navigator.userAgent || "")
  || (navigator.maxTouchPoints > 1 && window.matchMedia && window.matchMedia("(pointer:coarse)").matches);
const isStandalone = () => (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches)
  || window.navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent || "")
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/* ================= 工具 ================= */
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = n => String(n).padStart(2, "0");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const me = () => state.me;
const cap99 = n => n > 99 ? "99+" : String(n);
const initials = s => { s = s || ""; return s.length > 2 ? s.slice(-2) : s; };
const errMsg = (e, fb) => (e && (e.error || e.message)) || fb || "操作失败";

function todayStr() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function monthStr() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }
// 2026-09-10 → 今年显示「9月10日」，往年带上年份
function fmtDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
  if (!m) return ymd || "";
  return (+m[1] === new Date().getFullYear() ? "" : m[1] + "年") + `${+m[2]}月${+m[3]}日`;
}
function fmtDateFull(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
  return m ? `${m[1]}年${+m[2]}月${+m[3]}日` : (ymd || "");
}
function fmtMonth(ym) { const m = /^(\d{4})-(\d{2})$/.exec(ym || ""); return m ? `${m[1]}年${+m[2]}月` : (ym || ""); }
function fmtStamp(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmtTime(ms) {
  if (!ms) return "";
  const diff = Date.now() - ms;
  if (diff < 60000) return "刚刚";
  if (diff < 3600000) return Math.floor(diff / 60000) + "分钟前";
  if (diff < 86400000) return Math.floor(diff / 3600000) + "小时前";
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// 金额统一以「分」为单位在前后端传递
function money(cents) {
  const n = Math.round(cents || 0);
  const parts = (Math.abs(n) / 100).toFixed(2).split(".");
  return (n < 0 ? "-" : "") + "¥" + parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + parts[1];
}
// 大号金额：¥ 和角分小一号，整数部分更醒目
function moneyHtml(cents, cls) {
  const s = money(cents).replace("¥", "");
  const neg = s.charAt(0) === "-";
  const parts = s.replace("-", "").split(".");
  return `<span class="money ${cls || ""}">${neg ? "-" : ""}<span class="cur">¥</span>${parts[0]}<span class="dec">.${parts[1]}</span></span>`;
}
const sumOf = list => list.reduce((s, c) => s + c.amount, 0);
const catOf = k => CATEGORIES.find(x => x.k === k) || { k, c: "#64748B", ic: "dots" };
function catStyle(k) {
  const hex = catOf(k).c, n = parseInt(hex.slice(1), 16);
  return `--c:${hex};--cs:rgba(${n >> 16},${(n >> 8) & 255},${n & 255},.13)`;
}
function toast(s, sticky) {
  const m = $("msg"); m.textContent = s; m.classList.add("show");
  clearTimeout(toast._t);
  if (!sticky) toast._t = setTimeout(() => m.classList.remove("show"), 2600);
}

/* ================= 图标（线条图标，currentColor 跟主题色走） ================= */
const ICONS = {
  receipt: `<path d="M6 3.5h12a1 1 0 0 1 1 1V21l-2.5-1.6L14 21l-2-1.6L10 21l-2.5-1.6L5 21V4.5a1 1 0 0 1 1-1z"/><path d="M9 8.5h6M9 12h6M9 15.5h3.5"/>`,
  approve: `<circle cx="12" cy="12" r="8.5"/><path d="M8.2 12.3l2.6 2.6 5-5.3"/>`,
  stats: `<path d="M5 20V13M10.5 20V8M16 20V11M20.5 20V5"/><path d="M3.5 20.5h18" stroke-width="1.4"/>`,
  mine: `<circle cx="12" cy="8" r="3.6"/><path d="M4.8 20a7.2 7.2 0 0 1 14.4 0"/>`,
  staff: `<circle cx="9.5" cy="8" r="3.2"/><path d="M3.8 19.5a5.7 5.7 0 0 1 11.4 0"/><path d="M18 8.5v5M15.5 11h5"/>`,
  bell: `<path d="M6 9.5a6 6 0 0 1 12 0c0 4 1.4 5.6 1.4 5.6H4.6S6 13.5 6 9.5Z"/><path d="M10 19a2 2 0 0 0 4 0"/>`,
  plus: `<path d="M12 5v14M5 12h14"/>`,
  check: `<path d="M5 12.5l4.2 4.2L19 7"/>`,
  camera: `<path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2.2l1.4-2h5.8l1.4 2h2.2A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z"/><circle cx="12" cy="12.8" r="3.3"/>`,
  image: `<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="9.5" r="1.6"/><path d="M20.5 15.5l-5-5-9 9"/>`,
  file: `<path d="M14 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3.5V8h4.5"/>`,
  trash: `<path d="M3.5 6h17M8.5 6V4h7v2M6 6l1 14h10l1-14M10 10.5v5.5M14 10.5v5.5"/>`,
  edit: `<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>`,
  download: `<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19.5h14"/>`,
  chev: `<path d="M9.5 6l6 6-6 6"/>`,
  back: `<path d="M14.5 5.5 8 12l6.5 6.5"/>`,
  install: `<rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M12 7.5v7M9 11.5l3 3 3-3"/>`,
  car: `<path d="M3.5 15.5v-3l2-5a1.5 1.5 0 0 1 1.4-1h10.2a1.5 1.5 0 0 1 1.4 1l2 5v3a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z"/><path d="M3.5 12.5h17"/><circle cx="7.5" cy="16.5" r="1.8"/><circle cx="16.5" cy="16.5" r="1.8"/>`,
  box: `<path d="M12 3.2l7.6 4.3v9L12 20.8l-7.6-4.3v-9L12 3.2z"/><path d="M4.5 7.6L12 12l7.6-4.4M12 12v8.6"/>`,
  gear: `<circle cx="12" cy="12" r="3.2"/><path d="M12 3v2.6M12 18.4V21M3 12h2.6M18.4 12H21M5.6 5.6l1.9 1.9M16.5 16.5l1.9 1.9M5.6 18.4l1.9-1.9M16.5 7.5l1.9-1.9"/>`,
  bolt: `<path d="M13 3 5.5 13.5H12L11 21l7.5-10.5H12z"/>`,
  bowl: `<path d="M4 11h16a8 8 0 0 1-16 0z"/><path d="M9.5 7.5c0-1.6 1-1.6 1-3.2M13.5 7.5c0-1.6 1-1.6 1-3.2"/>`,
  pen: `<path d="M4 20h4L19 9l-4-4L4 16z"/>`,
  dots: `<circle cx="6" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="18" cy="12" r="1.4"/>`
};
const icon = k => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[k] || ""}</svg>`;
const APP_LOGO = `<svg viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs><linearGradient id="bx-lg" x1="60" y1="30" x2="440" y2="490" gradientUnits="userSpaceOnUse">
    <stop stop-color="#1FAA6E"/><stop offset=".55" stop-color="#157A4C"/><stop offset="1" stop-color="#0A4A30"/></linearGradient></defs>
  <rect width="512" height="512" rx="116" fill="url(#bx-lg)"/>
  <path d="M170 92H342A24 24 0 0 1 366 116V420L329.3 396 292.7 420 256 396 219.3 420 182.7 396 146 420V116A24 24 0 0 1 170 92Z" fill="#fff"/>
  <path d="M206 164 256 226 306 164M256 226V346M210 254H302M210 298H302" stroke="#157A4C" stroke-width="26" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

/* ================= API ================= */
async function api(method, path, body) {
  const headers = {};
  if (state.token) headers.Authorization = "Bearer " + state.token;
  const opts = { method, headers };
  if (body !== undefined) { headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  let r;
  try { r = await fetch("/api" + path, opts); }
  catch (e) { throw { error: "网络不通，请稍后再试", network: true }; }
  if (r.status === 401 && state.token) { A.forceLogout(); throw { error: "登录已失效，请重新登录", status: 401 }; }
  let j = null; try { j = await r.json(); } catch (e) { }
  if (!r.ok) throw Object.assign(j || { error: "请求失败" }, { status: r.status });
  return j;
}
// 带上传进度的提交（发票照片多、4G 网慢时，按钮上显示百分比，免得以为卡死）
function apiUpload(method, path, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, "/api" + path);
    if (state.token) x.setRequestHeader("Authorization", "Bearer " + state.token);
    if (x.upload && onProgress) x.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => {
      let j = null; try { j = JSON.parse(x.responseText); } catch (e) { }
      if (x.status === 401) { A.forceLogout(); return reject({ error: "登录已失效，请重新登录" }); }
      if (x.status >= 200 && x.status < 300) resolve(j); else reject(j || { error: "提交失败（" + x.status + "）" });
    };
    x.onerror = () => reject({ error: "网络不通，请稍后再试" });
    x.send(formData);
  });
}

/* ================= 发票缩略图 + 大图查看（跟单系统同一套逻辑） ================= */
const isImg = f => /^image\//.test(f.type || "");
const extOf = f => /pdf/.test(f.type || "") ? "PDF" : ((String(f.name || "").split(".").pop() || "文件").toUpperCase().slice(0, 5));
// files: [{url, type, name}]；removeFor(i) 返回删除按钮的 onclick 代码（编辑时才传）
function thumbsHtml(files, removeFor) {
  const gallery = files.filter(isImg).map(f => f.url);
  return files.map((f, i) => {
    const x = removeFor ? `<button type="button" class="ph-x" aria-label="移除" onclick="event.stopPropagation();${removeFor(i)}">✕</button>` : "";
    if (isImg(f)) {
      // HEIC 在非苹果浏览器里显示不出来，onerror 时退回成一个「HEIC」文件块
      return `<div class="ph-thumb"><img src="${esc(f.url)}" alt="发票" loading="lazy"
        data-gallery="${esc(JSON.stringify(gallery))}" data-i="${gallery.indexOf(f.url)}"
        onclick="A.lightboxFromEl(this)" onerror="this.parentNode.className+=' broken'"><span class="ph-broken">${esc(extOf(f))}</span>${x}</div>`;
    }
    return `<div class="ph-thumb ph-file"><a href="${esc(f.url)}" target="_blank" rel="noopener">${icon("file")}<span>${esc(extOf(f))}</span></a>${x}</div>`;
  }).join("");
}
// 大图：双指缩放 + 放大后拖动 + 双击放大/还原（页面本身锁定缩放，这里单独放开）
function attachLightboxGestures(img) {
  let scale = 1, tx = 0, ty = 0, mode = null;
  let startDist = 0, startScale = 1, startX = 0, startY = 0, startTx = 0, startTy = 0, lastTap = 0;
  const apply = () => { img.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`; };
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  img.addEventListener("touchstart", (e) => {
    if (e.touches.length === 2) {
      mode = "pinch"; startDist = dist(e.touches); startScale = scale; startTx = tx; startTy = ty; e.preventDefault();
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTap < 300) {
        if (scale > 1) { scale = 1; tx = 0; ty = 0; } else { scale = 2.5; }
        apply(); e.preventDefault();
      } else if (scale > 1) {
        mode = "pan"; startX = e.touches[0].clientX; startY = e.touches[0].clientY; startTx = tx; startTy = ty;
      }
      lastTap = now;
    }
  }, { passive: false });
  img.addEventListener("touchmove", (e) => {
    if (mode === "pinch" && e.touches.length === 2) {
      scale = Math.min(5, Math.max(1, startScale * dist(e.touches) / startDist)); apply(); e.preventDefault();
    } else if (mode === "pan" && e.touches.length === 1 && scale > 1) {
      tx = startTx + (e.touches[0].clientX - startX); ty = startTy + (e.touches[0].clientY - startY); apply(); e.preventDefault();
    }
  }, { passive: false });
  img.addEventListener("touchend", () => { if (scale <= 1) { scale = 1; tx = 0; ty = 0; apply(); } mode = null; });
  // 电脑上：双击放大/还原，放大后按住拖动
  img.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    if (scale > 1) { scale = 1; tx = 0; ty = 0; } else { scale = 2.5; }
    img.style.cursor = scale > 1 ? "grab" : "zoom-in"; apply();
  });
  img.addEventListener("mousedown", (e) => {
    if (scale <= 1) return;
    e.preventDefault();
    const sx = e.clientX, sy = e.clientY, ox = tx, oy = ty;
    const move = ev => { tx = ox + ev.clientX - sx; ty = oy + ev.clientY - sy; apply(); };
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  });
  img.style.cursor = "zoom-in";
}
function renderLightbox() {
  let el = $("lightbox");
  if (!lightbox) { if (el) el.remove(); return; }
  if (!el) { el = document.createElement("div"); el.id = "lightbox"; el.className = "lightbox"; document.body.appendChild(el); }
  const photos = lightbox.photos, i = lightbox.i;
  el.innerHTML = `<div class="lb-bar"><span class="lb-count num">${i + 1} / ${photos.length}</span>
      <span class="lb-tools"><a class="lb-open" href="${esc(photos[i])}" target="_blank" rel="noopener">原图</a>
      <button class="lb-close" onclick="A.closeLightbox()" aria-label="关闭">✕</button></span></div>
    <img class="lb-img" src="${esc(photos[i])}" alt="发票大图">
    ${photos.length > 1 ? `<button class="lb-nav prev" onclick="event.stopPropagation();A.lbStep(-1)" aria-label="上一张">‹</button>
      <button class="lb-nav next" onclick="event.stopPropagation();A.lbStep(1)" aria-label="下一张">›</button>` : ""}`;
  // 只有点黑色背景才关闭；点图片是为了缩放，不关
  el.onclick = (e) => { if (e.target === el) A.closeLightbox(); };
  const img = el.querySelector(".lb-img");
  if (img) attachLightboxGestures(img);
}

/* ================= 弹窗 ================= */
function modal(opts) { modalState = opts; renderModal(); }
function closeModal() { modalState = null; renderModal(); }
function renderModal() {
  const mask = $("mask");
  if (!modalState) { mask.classList.remove("show"); mask.innerHTML = ""; mask.onclick = null; return; }
  const o = modalState;
  mask.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
    <div class="m-title">${esc(o.title)}</div>
    ${o.body ? `<div class="m-body">${esc(o.body)}</div>` : ""}
    ${o.html ? `<div class="m-html">${o.html}</div>` : ""}
    ${o.input ? `<textarea class="in m-input" id="m-input" rows="2" maxlength="200" placeholder="${esc(o.placeholder || "")}"></textarea>` : ""}
    <div class="m-actions">
      <button class="btn ghost" onclick="A.modalCancel()">${esc(o.cancelText || "取消")}</button>
      <button class="btn ${o.danger ? "danger" : ""}" id="m-ok" onclick="A.modalOk()">${esc(o.okText || "确定")}</button>
    </div></div>`;
  mask.onclick = e => { if (e.target === mask && !o.sticky) A.modalCancel(); };
  mask.classList.add("show");
  if (o.input && !isMobileDevice()) setTimeout(() => { const i = $("m-input"); if (i) i.focus(); }, 60);
}

/* ================= 表单小控件 ================= */
// 日期：原生 input[type=date] 透明地盖满按钮直接接收点击，界面上显示中文「2026年9月10日」
function dateFieldHtml(id, v) {
  return `<div class="datefield">
    <button type="button" class="in date-btn" id="${id}--label" tabindex="-1">${esc(fmtDateFull(v))}</button>
    <input type="date" id="${id}" class="date-native" value="${esc(v || "")}" max="${todayStr()}" autocomplete="off"
      onchange="A.syncDateLabel('${id}')" onclick="A.openDate(this)"></div>`;
}
function loadingHtml() { return `<div class="loading"><div class="spinner"></div></div>`; }
function emptyHtml(ic, title, sub) {
  return `<div class="empty"><div class="empty-ic">${icon(ic)}</div><div class="empty-title">${esc(title)}</div>${sub ? `<div class="empty-sub">${esc(sub)}</div>` : ""}</div>`;
}
function catBarHtml(items, total, cls) {
  if (!total) return "";
  return `<span class="${cls}">${items.map(x => `<i style="${catStyle(x.category)};width:${(x.amount / total * 100).toFixed(2)}%" title="${esc(x.category)} ${money(x.amount)}"></i>`).join("")}</span>`;
}

/* ================= 路由 ================= */
// 子页面进栈并 pushState：安卓返回键、iOS 边缘右滑都能回到上一页
function go(v, id) {
  const sub = TOP_VIEWS.indexOf(v) < 0;
  if (sub) {
    backStack.push({ v: route.v, id: route.id });
    try { history.pushState({ bx: backStack.length }, ""); } catch (e) { }
  } else {
    if (route.v === "form") dropForm();
    backStack = [];
  }
  setRoute(v, id);
}
function setRoute(v, id) {
  // 审批、统计只有审批人和管理员能进；普通员工连入口都没有，直接打地址也回首页
  if ((v === "stats" || v === "approve") && !state.canView) v = "home";
  route = { v, id: id || null };
  if (v === "claim" && (!state.claim || state.claim.id !== id)) state.claim = null;
  lightbox = null; renderLightbox();
  render(); window.scrollTo(0, 0);
  loadView(v).then(render).catch(e => { render(); toast(errMsg(e, "加载失败")); });
}
function goBack() {
  if (history.state && history.state.bx) history.back();
  else popRoute();
}
function popRoute() {
  if (route.v === "form") dropForm();
  const prev = backStack.pop() || { v: "home" };
  setRoute(prev.v, prev.id);
}
window.addEventListener("popstate", () => {
  if (!me()) return;
  // 开着大图/弹窗时按返回键：只关掉它，不离开当前页
  if (lightbox || modalState) {
    lightbox = null; renderLightbox(); closeModal();
    if (TOP_VIEWS.indexOf(route.v) < 0) try { history.pushState({ bx: backStack.length }, ""); } catch (e) { }
    return;
  }
  if (TOP_VIEWS.indexOf(route.v) < 0) popRoute();
});

async function loadView(v) {
  if (v === "home") {
    state.mine = (await api("GET", "/claims/mine")).list;
  } else if (v === "approve") {
    const tab = state.approvals.tab;
    const r = await api("GET", "/claims/approvals?tab=" + tab);
    if (state.approvals.tab === tab) state.approvals.list = r.list;
  } else if (v === "stats") {
    const month = state.stats.month;
    const res = await Promise.all([api("GET", "/stats?month=" + month), api("GET", "/settlements")]);
    if (state.stats.month === month) { state.stats.data = res[0]; state.settlements = res[1].list; }
  } else if (v === "claim") {
    // 先记下要看的是哪张：请求回来时如果已经切到别的单了，就丢掉这个结果，免得显示张冠李戴
    const id = route.id;
    let c;
    try { c = (await api("GET", "/claims/" + id)).claim; }
    catch (e) { if (e && e.network) throw e; c = { id, missing: true }; }
    if (route.v === "claim" && route.id === id) state.claim = c;
  } else if (v === "form") {
    if (!state.form) state.form = newForm();
  } else if (v === "notifs") {
    state.notifs = (await api("GET", "/notifications")).list;
  } else if (v === "mine") {
    await refreshPushState();
  } else if (v === "staffList") {
    state.staffList = await api("GET", "/staff");
  }
}

/* ================= 布局 ================= */
function title() {
  if (route.v === "form") return state.form && state.form.id ? "修改报销" : "记一笔";
  return { home: "我的报销", approve: "审批", stats: "月底统计", mine: "我的", claim: "报销详情", notifs: "通知", staffList: "员工管理" }[route.v] || APP_NAME;
}
function render() {
  const app = $("app");
  document.body.classList.toggle("authed", !!me() && !showWelcome);
  if (showWelcome) { app.innerHTML = vWelcome(); return; }
  if (!me()) { document.body.classList.remove("hide-tabbar"); app.innerHTML = vLogin(); return; }
  if (route.v === "form" && $("f-amount")) A.syncForm();     // 重绘前先把表单里正在填的内容收回 state
  const sub = TOP_VIEWS.indexOf(route.v) < 0;
  document.body.classList.toggle("hide-tabbar", sub);
  const views = { home: vHome, approve: vApprove, stats: vStats, mine: vMine, form: vForm, claim: vClaim, notifs: vNotifs, staffList: vStaffList };
  const rightSlot = route.v === "staffList"
    ? `<button class="icon-btn" onclick="A.addStaff()" aria-label="新增员工">${icon("plus")}</button>`
    : (route.v === "notifs" ? "" : bellHtml());
  app.innerHTML = `${sidebarHtml()}
    <header class="navbar"><div class="navbar-in">
      <div class="nav-slot">${sub ? `<button class="nav-btn" onclick="goBack()" aria-label="返回">${icon("back")}<span>返回</span></button>` : ""}</div>
      <h1 class="nav-title">${esc(title())}</h1>
      <div class="nav-slot right">${rightSlot}</div>
    </div></header>
    <main class="page page-${route.v}">${(views[route.v] || vHome)()}</main>
    ${sub ? "" : tabbarHtml()}`;
  afterRender();
}
function bellHtml() {
  const n = state.counts.unread;
  return `<button class="icon-btn nav-bell" onclick="go('notifs')" aria-label="通知">${icon("bell")}${n ? `<span class="badge">${cap99(n)}</span>` : ""}</button>`;
}
function tabbarHtml() {
  // 中间是凸起的「记一笔」，两边对称：审批人和管理员是 报销 审批 ＋ 统计 我的；普通员工只有 报销 ＋ 我的
  const tabs = state.canView
    ? [["home", "报销", "receipt"], ["approve", "审批", "approve"], ["stats", "统计", "stats"], ["mine", "我的", "mine"]]
    : [["home", "报销", "receipt"], ["mine", "我的", "mine"]];
  const html = tabs.map(t => {
    const v = t[0];
    const badge = v === "approve" && state.counts.toApprove ? `<span class="badge">${cap99(state.counts.toApprove)}</span>`
      : v === "mine" && state.counts.unread ? `<span class="dot"></span>` : "";
    return `<button class="tab ${route.v === v ? "on" : ""}" onclick="go('${v}')"><span class="ti">${icon(t[2])}${badge}</span><span>${t[1]}</span></button>`;
  });
  html.splice(tabs.length / 2, 0, `<button class="tab-add" onclick="A.newClaim()" aria-label="记一笔"><span>${icon("plus")}</span></button>`);
  return `<nav class="tabbar">${html.join("")}</nav>`;
}
// 电脑端左侧边栏（≥1024px 才显示，CSS 控制）
function sidebarHtml() {
  const m = me();
  const items = [["home", "我的报销", "receipt"]];
  if (state.canView) items.push(["approve", "审批", "approve"], ["stats", "月底统计", "stats"]);
  items.push(["notifs", "通知", "bell"], ["mine", "我的", "mine"]);
  const active = (TOP_VIEWS.indexOf(route.v) >= 0 || route.v === "notifs") ? route.v : ((backStack[0] || {}).v || "home");
  return `<nav class="dsidebar">
    <div class="dsb-brand"><div class="dsb-logo">${APP_LOGO}</div><div><div class="dsb-name">${APP_NAME}</div><div class="dsb-co">${COMPANY_NAME}</div></div></div>
    <button class="btn dsb-new" onclick="A.newClaim()">${icon("plus")}记一笔</button>
    <div class="dsb-nav">${items.map(t => {
      const n = t[0] === "approve" ? state.counts.toApprove : t[0] === "notifs" ? state.counts.unread : 0;
      return `<button class="dsb-item ${active === t[0] ? "on" : ""}" onclick="go('${t[0]}')"><span class="dsb-ic">${icon(t[2])}</span><span class="dsb-l">${t[1]}</span>${n ? `<span class="badge">${cap99(n)}</span>` : ""}</button>`;
    }).join("")}</div>
    <div class="dsb-foot"><span class="avatar sm">${esc(initials(m.name))}</span>
      <div class="dsb-foot-main"><div class="dsb-foot-name">${esc(m.name)}</div><div class="dsb-foot-role">${esc(m.roleLabel || "")}</div></div></div>
  </nav>`;
}
function afterRender() {
  const zone = $("f-drop");
  if (zone) {
    // 电脑上可以把发票图片/PDF 直接拖进来，或者截图后 Ctrl+V 粘贴
    zone.ondragover = e => { e.preventDefault(); zone.classList.add("drag"); };
    zone.ondragleave = () => zone.classList.remove("drag");
    zone.ondrop = e => { e.preventDefault(); zone.classList.remove("drag"); A.addFileList(Array.prototype.slice.call(e.dataTransfer.files || [])); };
  }
  document.onpaste = route.v === "form" ? (e => {
    const files = Array.prototype.slice.call((e.clipboardData && e.clipboardData.files) || []);
    if (files.length) { e.preventDefault(); A.addFileList(files); }
  }) : null;
  const f = state.form;
  if (route.v === "form" && f && !f.focused && $("f-amount") && !isMobileDevice() && !f.id) { f.focused = true; $("f-amount").focus(); }
}

/* ================= 登录 / 欢迎 ================= */
function vLogin() {
  const installBtn = (isStandalone() || !isMobileDevice()) ? ""
    : `<button class="btn ghost block install-cta" onclick="A.install()">${icon("install")}安装到手机（像 App 一样用）</button>`;
  return `<div class="login-page"><div class="login-inner">
    <div class="login-brand"><div class="login-logo">${APP_LOGO}</div>
      <p class="login-company">${esc(COMPANY_NAME)}</p><h1 class="login-title">${esc(APP_NAME)}</h1></div>
    <div class="login-card">
      <label class="lg-field"><span>手机号</span>
        <input id="lg-phone" inputmode="tel" autocomplete="username" placeholder="请输入手机号"></label>
      <label class="lg-field"><span>密码</span>
        <input id="lg-pass" type="password" autocomplete="current-password" placeholder="请输入密码"
          onkeydown="if(event.key==='Enter')A.login()"></label>
    </div>
    <button class="btn block login-btn" id="lg-btn" onclick="A.login()">登 录</button>
    ${installBtn}
  </div></div>`;
}
function vWelcome() {
  return `<div class="login-page"><div class="login-inner"><div class="login-brand">
    <div class="login-logo">${APP_LOGO}</div>
    <p class="login-company">${esc(COMPANY_NAME)}</p><h1 class="login-title">${esc(APP_NAME)}</h1>
  </div></div></div>`;
}

/* ================= 我的报销（首页） ================= */
function tipHtml(ic, text, btn, js, closeJs) {
  return `<div class="tip"><span class="tip-ic">${icon(ic)}</span><span class="tip-main">${esc(text)}</span>
    <button class="act-btn" onclick="${js}">${esc(btn)}</button>
    <button class="tip-x" onclick="${closeJs}" aria-label="不再提示">✕</button></div>`;
}
function pushTipHtml() {
  if (lsGet(PUSH_TIP_KEY) || state.pushOn) return "";
  if (!pushSupported()) {
    return (isIOS() && !isStandalone()) ? tipHtml("install", "装到主屏幕后，才能收到审批提醒", "怎么装", "A.install()", "A.hideTip()") : "";
  }
  if (Notification.permission !== "default") return "";
  return tipHtml("bell", "开启通知，审批结果第一时间知道", "开启", "A.togglePush()", "A.hideTip()");
}
function claimRowHtml(c, opts) {
  opts = opts || {};
  const st = STATUS[c.status] || ["", ""];
  const head = opts.showUser ? `${c.userName} · ${c.category}` : c.category;
  const sub = [fmtDate(c.spentOn), c.reason || (opts.showUser ? "" : c.status === "pending" ? `等待${approverName()}审批` : c.approverName)].filter(Boolean).join(" · ");
  return `<button class="claim-row ${c.status}" onclick="A.openClaim('${c.id}')">
    <span class="cat-ic" style="${catStyle(c.category)}">${icon(catOf(c.category).ic)}</span>
    <span class="cr-main"><span class="cr-title"><span class="cr-title-t">${esc(head)}</span>${c.files.length ? `<span class="cr-att">${icon("image")}${c.files.length}</span>` : ""}</span>
      <span class="cr-sub">${esc(sub)}</span></span>
    <span class="cr-right">${moneyHtml(c.amount)}${opts.noStatus ? "" : `<span class="tag ${st[1]}">${st[0]}</span>`}</span>
  </button>`;
}
function groupByMonth(list) {
  const out = [];
  list.forEach(c => {
    const m = c.spentOn.slice(0, 7);
    if (!out.length || out[out.length - 1].month !== m) out.push({ month: m, items: [] });
    out[out.length - 1].items.push(c);
  });
  return out;
}
function vHome() {
  const list = state.mine;
  if (!list) return loadingHtml();
  const month = monthStr();
  const inMonth = list.filter(c => c.spentOn.slice(0, 7) === month && c.status !== "rejected");
  const apprM = sumOf(inMonth.filter(c => c.status === "approved"));
  const pendM = sumOf(inMonth.filter(c => c.status === "pending"));
  const setM = sumOf(inMonth.filter(c => c.status === "settled"));
  const waiting = sumOf(list.filter(c => c.status === "approved"));   // 已通过、还没报销 = 等着到账的钱
  const counts = { all: list.length, pending: 0, approved: 0, settled: 0, rejected: 0 };
  list.forEach(c => { counts[c.status]++; });
  const f = state.mineFilter;
  const shown = f === "all" ? list : list.filter(c => c.status === f);
  const hero = `<section class="hero">
    <div class="hero-label">本月报销 · ${+month.slice(5)}月</div>
    ${moneyHtml(apprM + pendM + setM, "xl")}
    <div class="hero-sub">${setM ? `<span>已报销 <b>${money(setM)}</b></span>` : ""}<span>已通过 <b>${money(apprM)}</b></span><span>待审批 <b>${money(pendM)}</b></span></div>
    <div class="hero-foot"><span class="hero-note">${waiting ? `待到账 <b>${money(waiting)}</b>` : "审批通过后，月底统一报销"}</span>
      <button class="hero-btn" onclick="A.newClaim()">${icon("plus")}记一笔</button></div>
  </section>`;
  if (!list.length) return pushTipHtml() + hero + emptyHtml("receipt", "还没有报销记录");
  const seg = `<div class="seg">${[["all", "全部"], ["pending", "待审批"], ["approved", "已通过"], ["settled", "已报销"], ["rejected", "已驳回"]].map(t =>
    `<button class="${f === t[0] ? "on" : ""}" onclick="A.mineFilter('${t[0]}')">${t[1]}${counts[t[0]] ? ` <span class="seg-n">${counts[t[0]]}</span>` : ""}</button>`).join("")}</div>`;
  const body = shown.length ? groupByMonth(shown).map(g => `<section class="group">
      <div class="group-title">${fmtMonth(g.month)}<span class="right">${money(sumOf(g.items.filter(c => c.status !== "rejected")))}</span></div>
      <div class="card">${g.items.map(c => claimRowHtml(c)).join("")}</div></section>`).join("")
    : emptyHtml("receipt", "没有" + ({ pending: "待审批", approved: "已通过", settled: "已报销", rejected: "被驳回" }[f] || "") + "的报销");
  return pushTipHtml() + hero + seg + body;
}

/* ================= 记一笔 / 修改 ================= */
// 审批人由管理员任命，全公司一个，提交时不用选
function newForm() {
  return { id: null, category: "", amount: "", spentOn: todayStr(), reason: "", keep: [], added: [] };
}
function formFiles() {
  const f = state.form;
  return f.keep.map(x => ({ url: x.url, type: x.type, name: x.name })).concat(f.added.map(x => ({ url: x.url, type: x.type, name: x.name })));
}
function formPhotosInner() {
  const f = state.form;
  const mobile = isMobileDevice();
  const removeFor = i => i < f.keep.length ? `A.removeFile('keep',${i})` : `A.removeFile('add',${i - f.keep.length})`;
  // 拍照和相册拆成两个入口：部分手机（尤其华为）在 <input multiple> 上会藏掉「拍照」（跟单系统踩过的坑）
  return thumbsHtml(formFiles(), removeFor) +
    (mobile ? `<label class="ph-add"><input type="file" accept="image/*" capture="environment" style="display:none" onchange="A.addFiles(this)">${icon("camera")}<span>拍照</span></label>` : "") +
    `<label class="ph-add"><input type="file" accept="image/*" multiple style="display:none" onchange="A.addFiles(this)">${icon("image")}<span>${mobile ? "相册" : "选图片"}</span></label>` +
    `<label class="ph-add"><input type="file" accept="application/pdf,.pdf" multiple style="display:none" onchange="A.addFiles(this)">${icon("file")}<span>PDF</span></label>`;
}
function vForm() {
  const f = state.form;
  if (!f) return loadingHtml();
  const n = f.keep.length + f.added.length;
  return `<div class="form-wrap">
    <section class="card amount-card">
      <label class="amount-label" for="f-amount">金额（元）</label>
      <div class="amount-box"><span class="amount-cur">¥</span>
        <input id="f-amount" class="amount-in" inputmode="decimal" placeholder="0.00" autocomplete="off" value="${esc(f.amount)}" oninput="A.amountInput(this)"></div>
      <div class="cat-chips" id="f-cats" role="radiogroup" aria-label="类别">${CATEGORIES.map(x =>
        `<button type="button" class="cat-chip ${f.category === x.k ? "on" : ""}" data-k="${x.k}" style="${catStyle(x.k)}" onclick="A.pickCat('${x.k}')">${icon(x.ic)}<span>${x.k}</span></button>`).join("")}</div>
    </section>
    <section class="group"><div class="card">
      <div class="field"><span>发生日期</span>${dateFieldHtml("f-date", f.spentOn)}</div>
      <label class="field"><span>事由 / 描述</span>
        <textarea class="in" id="f-reason" rows="2" maxlength="500" placeholder="例如：去惠锦一厂送货；刀子 3 把、机油 1 桶">${esc(f.reason)}</textarea></label>
    </div></section>
    <section class="group"><div class="group-title">发票 / 凭证<span class="right" id="f-count">${n ? n + " 个文件" : "张数不限"}</span></div>
      <div class="card card-pad drop-zone" id="f-drop">
        <div class="photos-grid" id="f-photos">${formPhotosInner()}</div>
        <div class="hint">${isMobileDevice() ? "点缩略图可以放大查看" : "可以把图片 / PDF 直接拖进来，或截图后 Ctrl+V 粘贴；点缩略图放大查看"}</div>
      </div></section>
    <div class="submit-bar"><div class="submit-bar-in">
      <button class="btn" id="f-submit" onclick="A.submitForm()">${submitLabel()}</button>
    </div></div>
  </div>`;
}
function submitLabel() {
  const f = state.form;
  const ok = f && /^\d+(\.\d{1,2})?$/.test(f.amount) && Number(f.amount) > 0;
  return (f && f.id ? "保存并重新提交" : "提交报销") + (ok ? " · " + money(Math.round(Number(f.amount) * 100)) : "");
}
function dropForm() {
  const f = state.form;
  if (f) f.added.forEach(x => { try { URL.revokeObjectURL(x.url); } catch (e) { } });
  state.form = null;
}
// 手机拍的发票动辄 3~8MB：长边压到 2000px、JPEG 85% 质量，文字依然清晰，上传快、服务器也省空间。
// 压不小（或者浏览器解不开，比如电脑上的 HEIC）就原样上传。
function loadImg(blob) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); res(img); };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error("decode")); };
    img.src = url;
  });
}
async function prepareFile(file) {
  let type = file.type || "";
  if (!type && /\.(heic|heif)$/i.test(file.name || "")) type = "image/heic";
  if (!type && /\.pdf$/i.test(file.name || "")) type = "application/pdf";
  const name = file.name || ("发票_" + Date.now() + ".jpg");
  const plain = { blob: type === file.type ? file : new Blob([file], { type }), name, type };
  if (!/^image\/(jpeg|png|webp)$/.test(type) || file.size < 500 * 1024) return plain;
  try {
    const img = await loadImg(file);
    const s = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.round(img.naturalWidth * s), h = Math.round(img.naturalHeight * s);
    const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
    const ctx = cv.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h);      // PNG 透明底转 JPEG 不能变黑
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise(r => cv.toBlob(r, "image/jpeg", 0.85));
    if (!blob || blob.size >= file.size) return plain;
    return { blob, name: name.replace(/\.[^.]+$/, "") + ".jpg", type: "image/jpeg" };
  } catch (e) { return plain; }
}
function refreshPhotos() {
  const f = state.form; if (!f) return;
  const el = $("f-photos"); if (el) el.innerHTML = formPhotosInner();
  const n = f.keep.length + f.added.length;
  const c = $("f-count"); if (c) c.textContent = n ? n + " 个文件" : "张数不限";
}

/* ================= 报销详情 ================= */
function claimActionsHtml(c) {
  const b = [];
  if (c.can.delete) b.push(`<button class="btn ghost danger icon-only" aria-label="删除" onclick="A.deleteClaim('${c.id}')">${icon("trash")}</button>`);
  if (c.can.edit) b.push(`<button class="btn ghost" onclick="A.editClaim()">${icon("edit")}${c.status === "rejected" ? "修改后重新提交" : "修改"}</button>`);
  if (c.can.decide) {
    if (c.status === "pending") b.push(`<button class="btn ghost danger" onclick="A.reject('${c.id}')">驳回</button>`, `<button class="btn" onclick="A.approve('${c.id}')">${icon("check")}通过</button>`);
    else if (c.status === "approved" && c.userId !== me().id) b.push(`<button class="btn ghost danger" onclick="A.reject('${c.id}')">改为驳回</button>`);
    else if (c.status === "rejected") b.push(`<button class="btn ghost" onclick="A.approve('${c.id}')">改为通过</button>`);
  }
  return b.length ? `<div class="submit-bar"><div class="submit-bar-in">${b.join("")}</div></div>` : "";
}
function vClaim() {
  const c = state.claim;
  if (!c) return loadingHtml();
  if (c.missing) return emptyHtml("receipt", "这张报销单不存在", "可能已经报销结清，或者被删除了");
  const st = STATUS[c.status];
  const kv = (k, v) => `<div class="kv"><span class="k">${k}</span><span class="v">${v}</span></div>`;
  return `<div class="detail">
    <section class="card detail-head">
      <div class="dh-top"><span class="cat-ic lg" style="${catStyle(c.category)}">${icon(catOf(c.category).ic)}</span>
        <div><div class="dh-cat">${esc(c.category)}</div><div class="dh-sub">${esc(c.userName)} · ${fmtDateFull(c.spentOn)}</div></div>
        <span class="tag ${st[1]}">${st[0]}</span></div>
      <div class="dh-amount">${moneyHtml(c.amount, "xl")}</div>
      ${c.reason ? `<div class="dh-reason">${esc(c.reason)}</div>` : `<div class="dh-reason muted">没有填写事由</div>`}
      ${c.status === "rejected" ? `<div class="note bad">${esc(c.approverName)} 驳回了${c.rejectReason ? "：" + esc(c.rejectReason) : ""}</div>` : ""}
      ${c.status === "approved" ? `<div class="note ok">${esc(c.approverName)} 已通过，等月底统一报销</div>` : ""}
      ${c.status === "settled" ? `<div class="note info">已报销${c.settledAt ? "（" + fmtStamp(c.settledAt) + "）" : ""}</div>` : ""}
    </section>
    <section class="group"><div class="group-title">发票 / 凭证<span class="right">${c.files.length} 个文件</span></div>
      <div class="card card-pad">${c.files.length ? `<div class="photos-grid lg">${thumbsHtml(c.files)}</div>` : `<span class="muted">没有附发票</span>`}</div></section>
    <section class="group"><div class="card">
      ${kv("报销人", esc(c.userName))}${kv("审批人", c.approverName ? esc(c.approverName) : esc("等待" + approverName() + "审批"))}${kv("发生日期", fmtDateFull(c.spentOn))}
      ${kv("提交时间", fmtStamp(c.createdAt))}${c.decidedAt ? kv(c.status === "rejected" ? "驳回时间" : "审批时间", fmtStamp(c.decidedAt)) : ""}
    </div></section>
    ${claimActionsHtml(c)}
  </div>`;
}

/* ================= 审批 ================= */
function apCardHtml(c) {
  const st = STATUS[c.status];
  const acts = c.status === "pending"
    ? (state.canAct ? `<div class="ap-acts"><button class="btn ghost danger" onclick="A.reject('${c.id}')">驳回</button><button class="btn" onclick="A.approve('${c.id}')">${icon("check")}通过</button></div>` : "")
    : `<div class="ap-status"><span class="tag ${st[1]}">${st[0]}</span><span>${fmtTime(c.decidedAt)}${c.rejectReason ? " · " + esc(c.rejectReason) : ""}</span>
        ${c.approverName ? `<span class="ap-approver">审批人 ${esc(c.approverName)}</span>` : ""}</div>`;
  return `<article class="card ap-card">
    <div class="ap-head" onclick="A.openClaim('${c.id}')"><span class="avatar sm">${esc(initials(c.userName))}</span>
      <div class="ap-who"><div class="ap-name">${esc(c.userName)}</div><div class="ap-time">${fmtTime(c.createdAt)}提交</div></div>
      ${moneyHtml(c.amount, "lg")}</div>
    <div class="ap-body" onclick="A.openClaim('${c.id}')">
      <div class="ap-meta"><span class="cat-pill" style="${catStyle(c.category)}">${icon(catOf(c.category).ic)}${esc(c.category)}</span><span class="ap-date">${fmtDate(c.spentOn)}</span></div>
      ${c.reason ? `<div class="ap-reason">${esc(c.reason)}</div>` : ""}</div>
    ${c.files.length ? `<div class="photos-grid sm">${thumbsHtml(c.files)}</div>` : `<div class="ap-nofile">未附发票</div>`}
    ${acts}
  </article>`;
}
function vApprove() {
  const a = state.approvals;
  const seg = `<div class="seg">
    <button class="${a.tab === "pending" ? "on" : ""}" onclick="A.apTab('pending')">待审批${state.counts.toApprove ? ` <span class="seg-n">${state.counts.toApprove}</span>` : ""}</button>
    <button class="${a.tab === "done" ? "on" : ""}" onclick="A.apTab('done')">已处理</button></div>`;
  // 管理员看得到所有单子和发票，但通过/驳回的按钮只有审批人才有（不另外写提示，按钮没有就是没权限）
  if (!a.list) return seg + loadingHtml();
  if (!a.list.length) {
    return seg + (a.tab === "pending" ? emptyHtml("approve", "没有待审批的报销") : emptyHtml("approve", "还没有处理过的报销"));
  }
  const top = a.tab === "pending" ? `<div class="bar-top"><span>${a.list.length} 笔 · 合计 <b>${money(sumOf(a.list))}</b></span>
    ${a.list.length > 1 && state.canAct ? `<button class="act-btn" onclick="A.approveAll()">${icon("check")}全部通过</button>` : ""}</div>` : "";
  return seg + top + `<div class="ap-list">${a.list.map(apCardHtml).join("")}</div>`;
}

/* ================= 月底统计 ================= */
function personHtml(p) {
  const open = !!state.stats.open[p.userId];
  const top = p.cats.slice(0, 3).map(x => `${x.category} ${money(x.amount)}`).join("、") + (p.cats.length > 3 ? " 等" : "");
  const rows = p.claims.map(c => `<tr>
      <td>${fmtDateFull(c.spentOn)}</td>
      <td><span class="cat-pill" style="${catStyle(c.category)}">${icon(catOf(c.category).ic)}${esc(c.category)}</span></td>
      <td class="reason" onclick="A.openClaim('${c.id}')">${esc(c.reason || "—")}</td>
      <td>${esc(c.approverName)}</td>
      <td class="r">${money(c.amount)}</td>
      <td>${c.files.length ? `<div class="photos-grid xs">${thumbsHtml(c.files)}</div>` : `<span class="muted">—</span>`}</td></tr>`).join("");
  return `<div class="person ${open ? "open" : ""}">
    <button class="person-row" data-uid="${esc(p.userId)}" onclick="A.togglePerson(this.getAttribute('data-uid'))" aria-expanded="${open}">
      <span class="avatar sm">${esc(initials(p.userName))}</span>
      <span class="p-main"><span class="p-name">${esc(p.userName)}<span class="p-count">${p.count} 笔</span></span>
        <span class="p-sub">${esc(top)}</span>${catBarHtml(p.cats, p.amount, "minibar")}</span>
      <span class="p-amt">${moneyHtml(p.amount)}</span><span class="chev">${icon("chev")}</span>
    </button>
    ${open ? `<div class="p-detail">
      <div class="only-mobile p-lines">${p.claims.map(c => claimRowHtml(c, { noStatus: true })).join("")}</div>
      <div class="only-desk tbl-wrap"><table class="tbl">
        <thead><tr><th>日期</th><th>类别</th><th>描述</th><th>审批人</th><th class="r">金额</th><th>发票</th></tr></thead>
        <tbody>${rows}<tr class="sum"><td colspan="4">汇总</td><td class="r">${money(p.amount)}</td><td></td></tr></tbody>
      </table></div>
      <div class="p-acts"><span class="p-total">小计 <b>${money(p.amount)}</b></span>
        ${state.canAct ? `<button class="btn mini" data-uid="${esc(p.userId)}" onclick="A.settle(this.getAttribute('data-uid'))">${icon("check")}${esc(p.userName)} 已报销</button>` : ""}</div>
    </div>` : ""}
  </div>`;
}
function vStats() {
  const s = state.stats, d = s.data;
  if (!d) return loadingHtml();
  const months = d.months.slice();
  if (s.month && months.indexOf(s.month) < 0) months.unshift(s.month);
  const chips = `<div class="month-chips">${[["", "全部待报销"]].concat(months.map(m => [m, fmtMonth(m)])).map(t =>
    `<button class="m-chip ${s.month === t[0] ? "on" : ""}" onclick="A.statsMonth('${t[0]}')">${t[1]}</button>`).join("")}</div>`;
  const legend = `<div class="legend">${d.byCategory.map(x => `<span style="${catStyle(x.category)}"><i></i>${esc(x.category)} <b>${money(x.amount)}</b></span>`).join("")}</div>`;
  const card = `<section class="card stat-card">
    <div class="stat-label">${s.month ? fmtMonth(s.month) : "全部"} · 待报销合计</div>
    ${moneyHtml(d.total, "xl")}
    <div class="stat-sub">${d.count} 笔 · ${d.people.length} 人${d.scope === "mine" ? " · 只含你审批通过的" : ""}</div>
    ${d.count ? catBarHtml(d.byCategory, d.total, "catbar") + legend : ""}
    ${d.pending.count ? `<div class="note warn">另有 ${d.pending.count} 笔待审批（${money(d.pending.amount)}）还没算进来</div>` : ""}
    ${d.count && state.canAct ? `<div class="stat-acts"><button class="btn" onclick="A.settle('')">${icon("check")}全部已报销</button>
      <button class="btn ghost" onclick="A.exportStats()">${icon("download")}导出明细</button></div>` : ""}
  </section>`;
  const people = d.people.length
    ? `<section class="group"><div class="group-title">按报销人<span class="right">点开看明细</span></div>
        <div class="card">${d.people.map(personHtml).join("")}</div></section>`
    : emptyHtml("stats", "没有待报销的单子");
  return chips + card + people + settlementsHtml();
}
function settlementsHtml() {
  const l = state.settlements || [];
  if (!l.length) return "";
  return `<section class="group"><div class="group-title">结清记录</div><div class="card">${l.map(x => `<div class="row-item">
    <div class="row-main"><div class="row-label">${esc(x.payees)}</div>
      <div class="row-sub">${fmtStamp(x.createdAt)} · ${x.count} 笔 · ${esc(x.by)} 确认${x.kept ? ` · 还保留着 ${x.kept} 笔记录` : ""}</div></div>
    <div class="row-value num">${money(x.amount)}</div>
    ${x.kept && state.canAct ? `<button class="act-btn danger" onclick="A.purgeSettlement('${x.id}')">删除记录</button>` : ""}</div>`).join("")}</div></section>`;
}
function fileNameFromDisposition(h) {
  const m = /filename\*=UTF-8''([^;]+)/i.exec(h || "");
  try { return m ? decodeURIComponent(m[1]) : ""; } catch (e) { return ""; }
}
// 保存导出文件：手机上优先走系统分享（存到「文件」/发微信），电脑上直接下载
async function saveBlob(blob, name) {
  if (isMobileDevice() && navigator.canShare && typeof File === "function") {
    try {
      const file = new File([blob], name, { type: blob.type || "application/octet-stream" });
      if (navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return true; }
    } catch (e) {
      if (e && e.name === "AbortError") return false;     // 用户自己取消了分享面板
    }
  }
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = name; a.rel = "noopener";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    return true;
  } catch (e) { return false; }
}

/* ================= 通知 / 我的 ================= */
function vNotifs() {
  const l = state.notifs;
  if (!l) return loadingHtml();
  if (!l.length) return emptyHtml("bell", "暂无通知");
  const unread = l.filter(n => !n.read).length;
  return `${unread ? `<div class="bar-top"><span>${unread} 条未读</span><button class="act-btn" onclick="A.readAll()">全部已读</button></div>` : ""}
    <div class="card">${l.map(n => `<button class="notif ${n.read ? "" : "unread"}" onclick="A.openNotif('${n.id}','${n.claimId || ""}')">
      <span class="notif-dot"></span><span class="notif-main"><span class="notif-text">${esc(n.text)}</span><span class="notif-time">${fmtTime(n.createdAt)}</span></span>
      ${n.claimId ? `<span class="chev">${icon("chev")}</span>` : ""}</button>`).join("")}</div>`;
}
function vMine() {
  const m = me();
  const row = (ic, color, label, sub, right, js) => `<${js ? `button class="row-item tap" onclick="${js}"` : `div class="row-item"`}>
    <span class="row-ic" style="background:${color}">${icon(ic)}</span>
    <div class="row-main"><div class="row-label">${label}</div>${sub ? `<div class="row-sub">${sub}</div>` : ""}</div>${right}</${js ? "button" : "div"}>`;
  let push = "";
  if (pushSupported()) {
    push = row("bell", "#FF9500", "系统推送", "App 没打开也能收到审批提醒",
      `<button class="sw ${state.pushOn ? "on" : ""}" role="switch" aria-checked="${!!state.pushOn}" aria-label="系统推送" onclick="A.togglePush()"><i></i></button>`);
  } else if (isIOS() && !isStandalone()) {
    push = row("bell", "#FF9500", "系统推送", "iPhone 要先「添加到主屏幕」，从桌面图标打开后才能开启", "");
  }
  const unread = state.counts.unread;
  return `<section class="card profile"><span class="avatar lg">${esc(initials(m.name))}</span>
      <div><div class="pf-name">${esc(m.name)}</div><div class="pf-sub">${esc(m.roleLabel || "")}${m.roleLabel ? " · " : ""}${esc(m.phone)}</div></div></section>
    <section class="group"><div class="card">
      ${row("bell", "#167A4C", "通知", "", `${unread ? `<span class="badge">${cap99(unread)}</span>` : ""}<span class="chev">${icon("chev")}</span>`, "go('notifs')")}
      ${push}
      ${isStandalone() ? "" : row("install", "#34C759", isMobileDevice() ? "安装到手机" : "安装到电脑", "像 App 一样从桌面打开", `<span class="chev">${icon("chev")}</span>`, "A.install()")}
    </div></section>
    ${(m.isAdmin || m.isApprover) ? `<section class="group"><div class="group-title">管理</div><div class="card">
      ${m.isAdmin ? row("approve", "#167A4C", "审批人",
        state.approver ? "负责审批所有人的报销、确认已报销" : "还没任命，暂时由你自己审批",
        `<span class="row-value">${esc(state.approver ? state.approver.name : "未任命")}</span><span class="chev">${icon("chev")}</span>`,
        "A.pickApprover()") : ""}
      ${row("staff", "#0A84FF", "员工管理", "",
        `<span class="chev">${icon("chev")}</span>`, "go('staffList')")}
    </div></section>` : ""}
    <section class="group"><div class="group-title">账号</div><div class="card">
      ${row("gear", "#8E8E93", "修改密码", "", `<span class="chev">${icon("chev")}</span>`, "A.changePassword()")}
    </div></section>
    <section class="group"><div class="card"><button class="row-item tap danger-row" onclick="A.logout()"><div class="row-main"><div class="row-label">退出登录</div></div></button></div></section>`;
}
/* ================= 员工管理（管理员 + 审批人） ================= */
function vStaffList() {
  const d = state.staffList;
  if (!d) return loadingHtml();
  if (!d.list.length) return emptyHtml("staff", "还没有员工", "点右上角「+」加第一个");
  return `<div class="card">${d.list.map((u) => `<div class="row-item">
    <button class="tap" onclick="A.editStaff('${u.id}')" aria-label="编辑 ${esc(u.name)}"
      style="display:flex;align-items:center;gap:12px;flex:1;min-width:0;cursor:pointer;background:none;border:0;padding:0;margin:0;text-align:left;font:inherit;color:inherit">
      <span class="row-ic" style="background:#0A84FF">${icon("staff")}</span>
      <div class="row-main"><div class="row-label">${esc(u.name)}</div>
        <div class="row-sub">${esc(u.roleLabel || "")} · ${esc(u.phone)}</div></div>
    </button>
    <button class="icon-btn" onclick="A.removeStaff('${u.id}')" aria-label="删除 ${esc(u.name)}">${icon("trash")}</button>
  </div>`).join("")}</div>`;
}

/* ================= 系统推送 ================= */
function b64ToU8(base64) {
  const pad4 = "=".repeat((4 - base64.length % 4) % 4);
  const raw = atob((base64 + pad4).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
async function refreshPushState() {
  if (!pushSupported()) { state.pushOn = false; return; }
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    state.pushOn = !!(reg && await reg.pushManager.getSubscription());
  } catch (e) { state.pushOn = false; }
}

/* ================= 轮询角标 ================= */
function applyMe(r) {
  state.me = r.user; state.counts = r.counts;
  state.canView = !!r.canView; state.canAct = !!r.canAct; state.approver = r.approver || null;
}
async function refreshCounts() {
  if (!state.token || document.hidden) return;
  try {
    const r = await api("GET", "/me");
    const changed = r.counts.toApprove !== state.counts.toApprove || r.counts.unread !== state.counts.unread
      || !!r.canView !== state.canView || !!r.canAct !== state.canAct
      || (r.approver ? r.approver.id : "") !== (state.approver ? state.approver.id : "");
    applyMe(r);
    if (!changed || modalState) return;
    if (route.v === "approve" && state.approvals.tab === "pending") await loadView("approve").catch(() => { });
    if (route.v !== "form") render();           // 正在填表时不重绘，免得打断输入
  } catch (e) { }
}
function startPoll() { if (!pollTimer) pollTimer = setInterval(refreshCounts, 20000); }
function stopPoll() { clearInterval(pollTimer); pollTimer = null; }
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshCounts(); });

/* ================= 事件处理 ================= */
const A = {
  /* ---- 登录 ---- */
  async login() {
    const phone = ($("lg-phone") || {}).value || "", pass = ($("lg-pass") || {}).value || "";
    if (!phone.trim() || !pass) return toast("请填写手机号和密码");
    const btn = $("lg-btn"); if (btn) btn.disabled = true;
    try {
      const r = await api("POST", "/login", { phone: phone.trim(), password: pass });
      state.token = r.token; lsSet(TOKEN_KEY, r.token);
      showWelcome = true; render();
      const res = await Promise.all([api("GET", "/me"), sleep(700)]);
      applyMe(res[0]);
      showWelcome = false; startPoll(); refreshPushState();
      go("home");
    } catch (e) {
      showWelcome = false; render();
      toast(errMsg(e, "登录失败"));
    }
  },
  logout() {
    modal({ title: "退出登录？", body: "下次需要重新输入手机号和密码。", danger: true, okText: "退出", onOk: () => A.forceLogout() });
  },
  forceLogout() {
    // 退出时把这台设备的推送订阅也退掉，免得换人登录后这台手机还收到上一个人的通知
    if (state.token && pushSupported()) {
      const tok = state.token;
      navigator.serviceWorker.getRegistration().then(reg => reg && reg.pushManager.getSubscription()).then(sub => {
        if (!sub) return;
        fetch("/api/push/unsubscribe", { method: "POST", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => { });
        return sub.unsubscribe();
      }).catch(() => { });
    }
    state.pushOn = false;
    stopPoll(); dropForm();
    state.token = null; state.me = null;
    state.mine = state.approvers = state.notifs = state.claim = state.settlements = null;
    state.approvals = { tab: "pending", list: null };
    state.stats = { month: "", data: null, open: {} };
    state.counts = { toApprove: 0, unread: 0 }; state.canView = false; state.canAct = false; state.approver = null; state.lastExport = null;
    lsSet(TOKEN_KEY, null);
    backStack = []; route = { v: "home", id: null };
    closeModal(); lightbox = null; renderLightbox();
    render();
  },

  /* ---- 首页 ---- */
  mineFilter(k) { state.mineFilter = k; render(); },
  hideTip() { lsSet(PUSH_TIP_KEY, "1"); render(); },
  // 在已经加载过的各个列表里找这张单（详情页秒开；审批/报销时取它的版本号）
  findClaim(id) {
    const pools = [state.claim ? [state.claim] : null, state.mine, state.approvals.list]
      .concat(state.stats.data ? state.stats.data.people.map(p => p.claims) : []);
    for (const l of pools) {
      if (!l) continue;
      const hit = l.find(c => c && c.id === id && !c.missing);
      if (hit) return hit;
    }
    return null;
  },
  openClaim(id) {
    state.claim = A.findClaim(id);
    go("claim", id);
  },

  /* ---- 记一笔 ---- */
  newClaim() {
    if (route.v === "form") {
      if (state.form && !state.form.id) return;
      // 正在修改别的单时点「记一笔」：原地换成新表单，不再多压一层返回栈
      dropForm(); setRoute("form"); return;
    }
    dropForm();
    go("form");
  },
  editClaim() {
    const c = state.claim; if (!c) return;
    dropForm();
    state.form = {
      id: c.id, category: c.category, amount: (c.amount / 100).toFixed(2).replace(/\.00$/, ""),
      spentOn: c.spentOn, reason: c.reason, keep: c.files.slice(), added: []
    };
    go("form", c.id);
  },
  syncForm() {
    const f = state.form; if (!f) return;
    if ($("f-amount")) f.amount = $("f-amount").value.trim();
    if ($("f-date")) f.spentOn = $("f-date").value;
    if ($("f-reason")) f.reason = $("f-reason").value;
  },
  amountInput(el) {
    // 只留数字和一个小数点、最多两位小数。全角数字转半角；中文句号、全角点、逗号都当小数点
    let v = el.value.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      .replace(/[。．，,]/g, ".").replace(/[^\d.]/g, "");
    const i = v.indexOf(".");
    if (i >= 0) v = v.slice(0, i + 1) + v.slice(i + 1).replace(/\./g, "").slice(0, 2);
    if (v.charAt(0) === ".") v = "0" + v;
    v = v.replace(/^0+(\d)/, "$1").slice(0, 12);
    if (v !== el.value) el.value = v;
    if (state.form) { state.form.amount = v; const b = $("f-submit"); if (b && !b.disabled) b.textContent = submitLabel(); }
  },
  pickCat(k) {
    if (!state.form) return;
    state.form.category = k;
    document.querySelectorAll("#f-cats .cat-chip").forEach(b => b.classList.toggle("on", b.getAttribute("data-k") === k));
  },
  syncDateLabel(id) {
    const el = $(id), lab = $(id + "--label"); if (!el || !lab) return;
    lab.textContent = fmtDateFull(el.value);
    if (state.form && id === "f-date") state.form.spentOn = el.value;
  },
  openDate(el) { try { if (el.showPicker) el.showPicker(); } catch (e) { } },
  async addFiles(input) {
    const files = Array.prototype.slice.call(input.files || []);
    input.value = "";
    await A.addFileList(files);
  },
  async addFileList(files) {
    const f = state.form; if (!f || !files.length) return;
    const ok = files.filter(x => OK_TYPES.test(x.type || "") || /\.(heic|heif|pdf)$/i.test(x.name || ""));
    if (ok.length < files.length) toast("只支持图片和 PDF，其他文件已跳过");
    if (ok.length > 2) toast(`正在处理 ${ok.length} 个文件…`, true);
    for (const file of ok) {
      const out = await prepareFile(file);
      if (state.form !== f) return;     // 处理途中离开了表单
      f.added.push({ blob: out.blob, name: out.name, type: out.type, url: URL.createObjectURL(out.blob) });
      refreshPhotos();
    }
    if (ok.length > 2) toast(`已添加 ${ok.length} 个文件`);
  },
  removeFile(kind, i) {
    const f = state.form; if (!f) return;
    if (kind === "keep") f.keep.splice(i, 1);
    else { const x = f.added.splice(i, 1)[0]; if (x) try { URL.revokeObjectURL(x.url); } catch (e) { } }
    refreshPhotos();
  },
  async submitForm() {
    const f = state.form;
    if (!f || f.submitting) return;          // 上传途中再按 Ctrl+Enter / 连点，不能提交出两张一样的单
    A.syncForm();
    const amountEl = $("f-amount");
    if (!/^\d+(\.\d{1,2})?$/.test(f.amount) || Number(f.amount) <= 0) { toast("请填写金额"); if (amountEl) amountEl.focus(); return; }
    if (!f.category) return toast("请选择类别");
    if (!f.spentOn) return toast("请选择日期");
    const fd = new FormData();
    fd.append("category", f.category);
    fd.append("amount", f.amount);
    fd.append("spentOn", f.spentOn);
    fd.append("reason", f.reason || "");
    if (f.id) fd.append("keepFiles", JSON.stringify(f.keep.map(x => x.id)));
    f.added.forEach(x => fd.append("files", x.blob, x.name));
    const btn = $("f-submit");
    f.submitting = true;
    if (btn) { btn.disabled = true; btn.textContent = f.added.length ? "上传中 0%" : "提交中…"; }
    try {
      const r = await apiUpload(f.id ? "PUT" : "POST", f.id ? "/claims/" + f.id : "/claims", fd,
        p => { if (btn) btn.textContent = p >= 1 ? "保存中…" : `上传中 ${Math.round(p * 100)}%`; });
      toast(r.claim.status === "approved" ? "已记录（直接通过）" : `已提交，等待${approverName()}审批`);
      if (f.id) state.claim = r.claim;
      goBack();
    } catch (e) {
      f.submitting = false;
      if (btn) { btn.disabled = false; btn.textContent = submitLabel(); }
      toast(errMsg(e, "提交失败"));
    }
  },
  /* ---- 任命审批人（仅管理员） ---- */
  async pickApprover() {
    let d;
    try { d = await api("GET", "/approver"); }
    catch (e) { toast(errMsg(e, "打不开名单")); return; }
    const cur = d.approver ? d.approver.id : "";
    const opt = (id, name, sub) => `<label class="pick"><input type="radio" name="bx-ap" value="${esc(id)}"${id === cur ? " checked" : ""}>
      <span class="pick-main"><span class="pick-name">${esc(name)}</span>${sub ? `<span class="pick-sub">${esc(sub)}</span>` : ""}</span></label>`;
    const list = [opt("", "先不任命", "由管理员自己审批")].concat(d.staff.map(u => opt(u.id, u.name, u.roleLabel))).join("");
    modal({
      title: "谁负责审批报销？", okText: "保存",
      html: `<div class="m-body">全公司只有一个审批人。被任命的人能审批、确认已报销；你以后只能查看。</div>
        <div class="pick-list">${list}</div>`,
      onOk: async () => {
        const el = document.querySelector('input[name="bx-ap"]:checked');
        const id = el ? el.value : cur;
        if (id === cur) return;
        const r = await api("PUT", "/approver", { userId: id });
        toast(r.approver ? `已任命 ${r.approver.name} 为审批人` : "已取消任命，暂时由你审批");
        await refreshCounts();
        render();
      }
    });
  },
  /* ---- 改自己的密码 ---- */
  changePassword() {
    modal({
      title: "修改密码", okText: "保存",
      html: `<div class="card">
          <label class="field"><span>原密码</span><input class="in" id="pw-old" type="password" autocomplete="current-password"></label>
          <label class="field"><span>新密码</span><input class="in" id="pw-new" type="password" autocomplete="new-password" placeholder="至少 6 位"></label>
        </div>`,
      onOk: async () => {
        const val = (id) => { const el = $(id); return el ? el.value : ""; };
        await api("PUT", "/me/password", { oldPassword: val("pw-old"), newPassword: val("pw-new") });
        toast("密码已修改");
      }
    });
  },
  /* ---- 新增员工（管理员 + 审批人） ---- */
  async addStaff() {
    let d;
    try { d = await api("GET", "/staff"); }
    catch (e) { toast(errMsg(e, "打不开")); return; }
    const roleOpt = (k, label) => `<option value="${esc(k)}">${esc(label)}</option>`;
    const roleOpts = [roleOpt("admin", "管理员")].concat(d.roles.map(r => roleOpt(r.k, r.label))).join("");
    modal({
      title: "新增员工", okText: "保存",
      html: `<div class="m-body">填手机号、岗位，保存后立刻能登录，初始密码是 123456（员工自己登录后可以在「我的」里改）。</div>
        <div class="card">
          <label class="field"><span>姓名</span><input class="in" id="st-name" maxlength="40" autocomplete="off"></label>
          <label class="field"><span>手机号</span><input class="in" id="st-phone" type="tel" inputmode="numeric" maxlength="11" autocomplete="off"></label>
          <label class="field"><span>岗位</span><select class="in" id="st-role">${roleOpts}</select></label>
        </div>`,
      onOk: async () => {
        const val = (id) => { const el = $(id); return el ? el.value.trim() : ""; };
        const body = { name: val("st-name"), phone: val("st-phone"), role: val("st-role") };
        const r = await api("POST", "/staff", body);
        toast(`已添加 ${r.user.name}（${r.user.roleLabel}），初始密码 123456`);
        if (route.v === "staffList") { state.staffList = await api("GET", "/staff"); render(); }
      }
    });
  },
  /* ---- 编辑员工（管理员 + 审批人） ---- */
  editStaff(id) {
    const d = state.staffList;
    const u = d && d.list.find((x) => x.id === id);
    if (!u) { toast("没找到这个员工"); return; }
    const roleOpt = (k, label) => `<option value="${esc(k)}"${k === u.role ? " selected" : ""}>${esc(label)}</option>`;
    const roleOpts = [roleOpt("admin", "管理员")].concat(d.roles.map(r => roleOpt(r.k, r.label))).join("");
    modal({
      title: "编辑员工", okText: "保存",
      html: `<div class="card">
          <label class="field"><span>姓名</span><input class="in" id="st-name" maxlength="40" value="${esc(u.name)}"></label>
          <label class="field"><span>手机号</span><input class="in" id="st-phone" type="tel" inputmode="numeric" maxlength="11" value="${esc(u.phone)}"></label>
          <label class="field"><span>新密码</span><input class="in" id="st-pw" type="password" maxlength="64" autocomplete="new-password" placeholder="不改就留空"></label>
          <label class="field"><span>岗位</span><select class="in" id="st-role">${roleOpts}</select></label>
        </div>`,
      onOk: async () => {
        const val = (k) => { const el = $(k); return el ? el.value.trim() : ""; };
        const body = { name: val("st-name"), phone: val("st-phone"), role: val("st-role") };
        const pw = val("st-pw"); if (pw) body.password = pw;
        const r = await api("PUT", "/staff/" + id, body);
        toast(`已保存 ${r.user.name}`);
        state.staffList = await api("GET", "/staff"); render();
      }
    });
  },
  removeStaff(id) {
    const d = state.staffList;
    const u = d && d.list.find((x) => x.id === id);
    modal({
      title: `删除员工${u ? " " + u.name : ""}？`, body: "删除后这个账号不能再登录；他提交过的报销记录还留着。", danger: true, okText: "删除",
      onOk: async () => {
        await api("DELETE", "/staff/" + id);
        toast("已删除");
        state.staffList = await api("GET", "/staff"); render();
      }
    });
  },
  deleteClaim(id) {
    modal({
      title: "删除这张报销单？", body: "发票图片也会一起删除，删除后无法恢复。", danger: true, okText: "删除",
      onOk: async () => { await api("DELETE", "/claims/" + id); toast("已删除"); goBack(); }
    });
  },

  /* ---- 审批 ---- */
  apTab(t) { if (state.approvals.tab === t) return; state.approvals = { tab: t, list: null }; render(); loadView("approve").then(render).catch(e => toast(errMsg(e))); },
  // stale=true：服务端说单子刚被改过，整页重新拉最新的，别从列表里拿掉
  async afterDecision(id, stale) {
    if (route.v === "claim") await loadView("claim").catch(() => { });
    if (route.v === "approve" && (stale || state.approvals.tab === "done")) await loadView("approve").catch(() => { });
    else if (state.approvals.list && !stale) state.approvals.list = state.approvals.list.filter(c => c.id !== id);
    render(); refreshCounts();
  },
  async approve(id) {
    const c = A.findClaim(id);
    try { await api("POST", `/claims/${id}/approve`, { version: c ? c.version : 0 }); }
    catch (e) {
      toast(errMsg(e));
      if (e && e.status === 409) await A.afterDecision(id, true);
      return;
    }
    toast("已通过");
    await A.afterDecision(id);
  },
  reject(id) {
    modal({
      title: "驳回这张报销？", input: true, placeholder: "驳回原因（选填），比如：发票看不清", okText: "驳回", danger: true,
      onOk: async (reason) => {
        await api("POST", `/claims/${id}/reject`, { reason: reason || "" });
        toast("已驳回");
        A.afterDecision(id);
      }
    });
  },
  approveAll() {
    const l = state.approvals.list || [];
    if (!l.length) return;
    modal({
      title: `全部通过 ${l.length} 笔？`, body: `合计 ${money(sumOf(l))}。建议先点开看过发票再批。`, okText: "全部通过",
      onOk: async () => {
        const r = await api("POST", "/claims/approve-batch", { items: l.map(c => ({ id: c.id, version: c.version })) });
        toast(r.skipped && r.skipped.length ? `已通过 ${r.count} 笔；另有 ${r.skipped.length} 笔刚被修改过，请重新查看` : `已通过 ${r.count} 笔`);
        await loadView("approve").catch(() => { }); render(); refreshCounts();
      }
    });
  },

  /* ---- 统计 / 已报销 ---- */
  // 切月份时先清掉旧数据显示加载中：不然网慢时标题已经是「8月」、下面还是全部月份的单子，点「已报销」会报错范围
  statsMonth(m) { state.stats.month = m; state.stats.data = null; state.stats.open = {}; render(); loadView("stats").then(render).catch(e => toast(errMsg(e))); },
  togglePerson(uid) { state.stats.open[uid] = !state.stats.open[uid]; render(); },
  settle(userId) {
    const d = state.stats.data; if (!d) return;
    const people = userId ? d.people.filter(p => p.userId === userId) : d.people;
    const claims = people.reduce((a, p) => a.concat(p.claims), []);
    if (!claims.length) return;
    const amount = sumOf(claims);
    const who = userId ? people[0].userName : `${people.length} 人`;
    const nFiles = claims.reduce((s, c) => s + c.files.length, 0);
    modal({
      title: userId ? `确认 ${who} 已报销？` : "确认全部已报销？",
      html: `<div class="settle-box">${moneyHtml(amount, "lg")}<div class="settle-sub">${esc(who)} · ${claims.length} 笔 · ${nFiles} 个发票文件</div></div>`,
      okText: "已报销",
      onOk: async () => {
        let r;
        // 带上页面上每张单的版本号：确认期间有单子被改过/被别人报销了，服务端会整批拒绝
        try { r = await api("POST", "/settle", { items: claims.map(c => ({ id: c.id, version: c.version })) }); }
        catch (e) {
          if (e && e.status === 409) { toast(errMsg(e)); state.stats.open = {}; await loadView("stats").catch(() => { }); render(); return; }
          throw e;
        }
        state.stats.open = {};
        await loadView("stats").catch(() => { });
        render(); refreshCounts();
        A.askPurge(r);
      }
    });
  },
  // 报销确认之后再问要不要删记录：删了不占空间；保留的话标记为「已报销」，以后在结清记录里也能删
  askPurge(r) {
    modal({
      title: `已报销 ${r.count} 笔，共 ${money(r.amount)}`,
      html: `<div class="m-body">要把这 ${r.count} 笔记录${r.files ? `和 ${r.files} 个发票文件` : ""}从系统里删除吗？删除后无法恢复。<br>
        选「保留」会标记为已报销，以后也可以在「结清记录」里再删。</div>`,
      okText: "删除", danger: true, cancelText: "保留",
      onOk: async () => {
        const x = await api("POST", `/settlements/${r.id}/purge`);
        toast(`已删除 ${x.count} 笔记录`);
        await loadView("stats").catch(() => { }); render();
      },
      onCancel: () => toast("已保留，标记为已报销")
    });
  },
  purgeSettlement(id) {
    const s = (state.settlements || []).find(x => x.id === id);
    if (!s) return;
    modal({
      title: "删除这批报销记录？", body: `${s.payees} · ${s.kept} 笔记录连同发票文件一起删除，删除后无法恢复。`,
      danger: true, okText: "删除",
      onOk: async () => {
        const x = await api("POST", `/settlements/${id}/purge`);
        toast(`已删除 ${x.count} 笔记录`);
        await loadView("stats").catch(() => { }); render();
      }
    });
  },
  // 把统计页当前显示的单子导出成一个 Excel（发票图片嵌在表格里），不影响任何数据
  async exportStats() {
    const d = state.stats.data;
    if (!d || !d.count) return;
    const ids = d.people.reduce((a, p) => a.concat(p.claims.map(c => c.id)), []);
    toast("正在导出…", true);
    let r;
    try {
      r = await fetch("/api/export", {
        method: "POST",
        headers: { Authorization: "Bearer " + state.token, "Content-Type": "application/json" },
        body: JSON.stringify({ ids })
      });
    } catch (e) { return toast("网络不通，导出失败"); }
    if (!r.ok) {
      let j = null; try { j = await r.json(); } catch (e) { }
      return toast((j && j.error) || "导出失败");
    }
    const blob = await r.blob();
    const name = fileNameFromDisposition(r.headers.get("Content-Disposition")) || "报销明细.xlsx";
    const ok = await saveBlob(blob, name);
    toast(ok ? "已导出" : "没有保存");
  },

  /* ---- 通知 ---- */
  async readAll() {
    try { await api("POST", "/notifications/read-all"); } catch (e) { return toast(errMsg(e)); }
    (state.notifs || []).forEach(n => { n.read = true; });
    state.counts.unread = 0; render();
  },
  async openNotif(id, claimId) {
    const n = (state.notifs || []).find(x => x.id === id);
    if (n && !n.read) {
      n.read = true; state.counts.unread = Math.max(0, state.counts.unread - 1);
      api("POST", `/notifications/${id}/read`).catch(() => { });
    }
    if (claimId) A.openClaim(claimId); else render();
  },
  async togglePush() {
    if (!pushSupported()) return toast(isIOS() && !isStandalone() ? "iPhone 要先添加到主屏幕，从桌面图标打开后再开启" : "这个浏览器不支持系统推送");
    try {
      const reg = await navigator.serviceWorker.ready;
      const cur = await reg.pushManager.getSubscription();
      if (cur) {
        await api("POST", "/push/unsubscribe", { endpoint: cur.endpoint }).catch(() => { });
        await cur.unsubscribe().catch(() => { });
        state.pushOn = false; render(); return toast("已关闭系统推送");
      }
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { lsSet(PUSH_TIP_KEY, "1"); render(); return toast("没有通知权限，可以在浏览器或系统设置里打开"); }
      const k = await api("GET", "/push/public-key");
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(k.key) });
      await api("POST", "/push/subscribe", { subscription: sub.toJSON() });
      state.pushOn = true; render(); toast("已开启，有新审批或结果会提醒你");
    } catch (e) { toast("开启失败：" + errMsg(e, "未知原因")); }
  },

  /* ---- 安装到主屏 ---- */
  async install() {
    if (isStandalone()) return toast("已经是从桌面图标打开的了");
    if (deferredInstall) {                      // 安卓 / 电脑 Chrome、Edge：直接弹系统安装框
      deferredInstall.prompt();
      try { await deferredInstall.userChoice; } catch (e) { }
      deferredInstall = null;
      return;
    }
    const ua = navigator.userAgent || "";
    let steps;
    if (/MicroMessenger/i.test(ua)) {
      steps = `<div class="guide-step"><b>1.</b> 点右上角 <b>···</b> 菜单</div>
        <div class="guide-step"><b>2.</b> 选「在浏览器打开」（Safari 或手机自带浏览器）</div>
        <div class="guide-step"><b>3.</b> 再按浏览器里的步骤添加到主屏</div>
        <div class="guide-note">微信内置浏览器不能直接安装，要先用系统浏览器打开</div>`;
    } else if (isIOS()) {
      steps = `<div class="guide-step"><b>1.</b> 点底部的 <span class="ios-share"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M8 7l4-4 4 4"/><path d="M6 12v7a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-7"/></svg></span> 分享按钮</div>
        <div class="guide-step"><b>2.</b> 在菜单里找到 <b>「添加到主屏幕」</b></div>
        <div class="guide-step"><b>3.</b> 右上角点「添加」，桌面就出现图标了</div>`;
    } else if (isMobileDevice()) {
      steps = `<div class="guide-step"><b>1.</b> 点浏览器右上角 <b>⋮</b> 菜单</div>
        <div class="guide-step"><b>2.</b> 选 <b>「安装应用」</b> 或「添加到主屏幕」</div>
        <div class="guide-step"><b>3.</b> 确认，桌面就出现图标了</div>`;
    } else {
      steps = `<div class="guide-step"><b>1.</b> 用 Chrome 或 Edge 打开本页</div>
        <div class="guide-step"><b>2.</b> 点地址栏右侧的 <b>「安装」</b> 图标（或菜单里的「安装费用报销」）</div>
        <div class="guide-step"><b>3.</b> 之后从桌面/开始菜单直接打开</div>`;
    }
    modal({ title: isMobileDevice() ? "装到手机主屏" : "安装到电脑", html: `<div class="guide">${steps}</div>`, okText: "知道了" });
  },

  /* ---- 弹窗 / 大图 ---- */
  async modalOk() {
    const o = modalState; if (!o) return;
    const input = $("m-input");
    const btn = $("m-ok"); if (btn) btn.disabled = true;
    try {
      const keep = o.onOk ? await o.onOk(input ? input.value.trim() : undefined) : undefined;
      if (keep === false) { if (btn) btn.disabled = false; return; }
    } catch (e) {
      if (btn) btn.disabled = false;
      toast(errMsg(e)); return;
    }
    if (modalState === o) closeModal();      // onOk 里接着弹了新的弹窗就别关
  },
  modalCancel() { const o = modalState; closeModal(); if (o && o.onCancel) o.onCancel(); },
  lightboxFromEl(el) {
    try { lightbox = { photos: JSON.parse(el.getAttribute("data-gallery")), i: +el.getAttribute("data-i") || 0 }; renderLightbox(); }
    catch (e) { }
  },
  lbStep(d) {
    if (!lightbox) return;
    const n = lightbox.photos.length;
    lightbox.i = (lightbox.i + d + n) % n; renderLightbox();
  },
  closeLightbox() { lightbox = null; renderLightbox(); }
};

/* ================= 启动 ================= */
window.go = go; window.goBack = goBack; window.A = A;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredInstall = e; });
window.addEventListener("appinstalled", () => { deferredInstall = null; toast("已安装到桌面"); });
document.addEventListener("keydown", (e) => {
  if (lightbox) {
    if (e.key === "Escape") A.closeLightbox();
    else if (e.key === "ArrowLeft") A.lbStep(-1);
    else if (e.key === "ArrowRight") A.lbStep(1);
    return;
  }
  if (modalState && e.key === "Escape") { A.modalCancel(); return; }
  if (route.v === "form" && (e.metaKey || e.ctrlKey) && e.key === "Enter") A.submitForm();
});

(async function boot() {
  // 系统推送点进来会带 ?v=approve 之类的参数，决定进哪一页
  let startV = "";
  try {
    startV = new URLSearchParams(location.search).get("v") || "";
    if (location.search) history.replaceState(null, "", "/");
  } catch (e) { }
  if (state.token) {
    showWelcome = true; render();
    const p = api("GET", "/me").then(applyMe).catch(e => {
      if (e && e.network) toast("网络不通，请检查网络后刷新", true);
    });
    await Promise.all([p, sleep(700)]);
  }
  showWelcome = false;
  if (me()) {
    startPoll();
    refreshPushState().then(() => { if (route.v === "home" || route.v === "mine") render(); });
    go(TOP_VIEWS.indexOf(startV) >= 0 ? startV : "home");
  } else {
    render();
  }
})();
