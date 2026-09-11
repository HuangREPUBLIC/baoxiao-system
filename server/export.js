"use strict";
/**
 * 月底导出：直接一个 Excel 文件（不打 zip），发票图片嵌在表格里。
 *   「汇总」页：每人笔数 / 金额 / 各类别金额 + 合计
 *   每人一页明细：日期 | 金额 | 类别 | 描述 | 发票图片（一张单子几张发票就往右排几张），末行「汇总」
 * 图片按原图嵌入（前端上传时已压到长边 2000px），格子里按比例缩小显示，在 Excel 里拉大就能看清。
 * Excel 只能嵌 JPG / PNG / GIF：PDF 电子发票、WebP / HEIC 图片在格子里写上文件名，原件回系统里看。
 */
const fs = require("fs");
const path = require("path");
const ExcelJS = require("exceljs");
const { FILE_DIR } = require("./db");

const MONEY_FMT = "#,##0.00";
const DATE_FMT = 'yyyy"年"m"月"d"日"';
const IMG_BOX_W = 150, IMG_BOX_H = 158;   // 每张发票在格子里显示的最大宽、高（像素）
const IMG_COL_WIDTH = 23;                 // 图片列宽（字符数，约 165 像素）
const IMG_ROW_HEIGHT = 126;               // 带图片的行高（磅，约 168 像素）

const yuanNum = (cents) => Math.round(cents) / 100;
const yuanText = (cents) => (cents / 100).toFixed(2);
const sumCents = (list) => list.reduce((s, r) => s + r.amount_cents, 0);
// "YYYY-MM-DD" → UTC 零点的 Date，ExcelJS 按 UTC 换算成 Excel 日期，不受服务器时区影响
const toDate = (ymd) => { const [y, m, d] = ymd.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const filesOf = (r) => { try { return JSON.parse(r.files || "[]"); } catch (e) { return []; } };

// Excel 工作表名：≤31 字符、不能含 \/?*[]:、不能以单引号开头结尾、不能叫 History，
// 而且不区分大小写地不能重名（"Tom"/"tom" 并存 Excel 打开会报要修复）
function sheetNameFor(name, used) {
  let base = String(name || "").replace(/[\\/?*[\]:]/g, "_").replace(/^'+|'+$/g, "").trim().slice(0, 25);
  if (!base || base.toLowerCase() === "history") base = "报销人";
  let s = base;
  for (let n = 2; used.has(s.toLowerCase()); n++) s = `${base}(${n})`;
  used.add(s.toLowerCase());
  return s;
}

function monthLabel(rows) {
  const months = [...new Set(rows.map((r) => r.spent_on.slice(0, 7)))].sort();
  const fmt = (m) => `${m.slice(0, 4)}年${+m.slice(5, 7)}月`;
  if (months.length === 1) return fmt(months[0]);
  return `${fmt(months[0])}至${fmt(months[months.length - 1])}`;
}

// 读图片格式和宽高（按原比例缩放要用）。只认 Excel 能嵌的三种，其他返回 null
function imageInfo(buf) {
  if (buf.length > 24 && buf[0] === 0x89 && buf.toString("latin1", 1, 4) === "PNG") {
    return { ext: "png", w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  if (buf.length > 10 && buf.toString("latin1", 0, 4) === "GIF8") {
    return { ext: "gif", w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  }
  if (buf.length > 4 && buf[0] === 0xFF && buf[1] === 0xD8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xFF) { i++; continue; }
      const m = buf[i + 1];
      if (m === 0xFF) { i++; continue; }
      if (m === 0x01 || (m >= 0xD0 && m <= 0xD8)) { i += 2; continue; }   // 没有长度字段的标记
      // SOF 段（排除 DHT/JPG/DAC）里是图片高、宽
      if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
        return { ext: "jpeg", h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

const LINE = { style: "thin", color: { argb: "FFD0D0D0" } };
const BORDER = { top: LINE, left: LINE, bottom: LINE, right: LINE };
const HEAD_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2F2F2" } };
function styleRow(row, cols, opts) {
  opts = opts || {};
  for (let c = 1; c <= cols; c++) {
    const cell = row.getCell(c);
    cell.border = BORDER;
    cell.alignment = Object.assign({ vertical: "middle" }, cell.alignment || {});
    if (opts.bold) cell.font = { bold: true };
    if (opts.fill) cell.fill = HEAD_FILL;
  }
}
const setMoney = (row, from, to) => { for (let c = from; c <= to; c++) row.getCell(c).numFmt = MONEY_FMT; };
// 打印报销单时横向、宽度缩到一页
const PAGE = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };

/** rows: 已通过的报销单（数据库原始行）。返回 Promise<{ buffer, filename, count, cents }> */
async function buildExport(rows) {
  const byUser = new Map();
  for (const r of rows) {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, { id: r.user_id, name: r.user_name, claims: [] });
    byUser.get(r.user_id).claims.push(r);
  }
  const people = [...byUser.values()].sort((a, b) => a.name.localeCompare(b.name, "zh"));
  const categories = [...new Set(rows.map((r) => r.category))];
  const totalCents = sumCents(rows);
  const label = monthLabel(rows);

  const wb = new ExcelJS.Workbook();
  wb.creator = "费用报销";
  const usedSheetNames = new Set(["汇总"]);

  /* ---- 汇总页 ---- */
  const sum = wb.addWorksheet("汇总", { views: [{ state: "frozen", ySplit: 1 }], pageSetup: PAGE });
  const header = ["报销人", "笔数", "金额", ...categories];
  sum.columns = header.map((h, i) => ({ width: i === 0 ? 12 : i === 1 ? 8 : 13 }));
  styleRow(sum.addRow(header), header.length, { bold: true, fill: true });
  const catCents = (list, cat) => sumCents(list.filter((x) => x.category === cat));
  for (const p of people) {
    const row = sum.addRow([p.name, p.claims.length, yuanNum(sumCents(p.claims)),
      ...categories.map((cat) => { const cc = catCents(p.claims, cat); return cc ? yuanNum(cc) : null; })]);
    setMoney(row, 3, header.length);
    styleRow(row, header.length);
  }
  const total = sum.addRow(["合计", rows.length, yuanNum(totalCents), ...categories.map((cat) => yuanNum(catCents(rows, cat)))]);
  setMoney(total, 3, header.length);
  styleRow(total, header.length, { bold: true });

  /* ---- 每人明细页（发票图片嵌在单子那一行） ---- */
  for (const p of people) {
    const claims = p.claims.slice().sort((a, b) => a.spent_on.localeCompare(b.spent_on) || a.created_at - b.created_at);
    const files = claims.map((x) => filesOf(x).map((f) => {
      let buf = null;
      try { buf = fs.readFileSync(path.join(FILE_DIR, x.id, f.id)); } catch (e) { }
      return { f, buf, info: buf && imageInfo(buf) };
    }));
    const slots = Math.max(1, ...files.map((l) => l.length));
    const cols = 4 + slots;

    const ws = wb.addWorksheet(sheetNameFor(p.name, usedSheetNames), { views: [{ state: "frozen", ySplit: 1 }], pageSetup: PAGE });
    ws.columns = [{ width: 16 }, { width: 12 }, { width: 12 }, { width: 36 },
      ...Array.from({ length: slots }, () => ({ width: IMG_COL_WIDTH }))];
    const head = ws.addRow(["日期", "金额", "类别", "描述", "发票图片"]);
    if (slots > 1) ws.mergeCells(1, 5, 1, cols);
    styleRow(head, cols, { bold: true, fill: true });

    claims.forEach((x, i) => {
      const row = ws.addRow([toDate(x.spent_on), yuanNum(x.amount_cents), x.category, x.reason || ""]);
      row.getCell(1).numFmt = DATE_FMT;
      row.getCell(2).numFmt = MONEY_FMT;
      row.getCell(4).alignment = { vertical: "middle", wrapText: true };
      const list = files[i];
      if (list.some((it) => it.info)) row.height = IMG_ROW_HEIGHT;
      else if (list.length) row.height = 36;
      list.forEach((it, k) => {
        if (it.info && it.info.w > 0 && it.info.h > 0) {
          const s = Math.min(IMG_BOX_W / it.info.w, IMG_BOX_H / it.info.h);
          const id = wb.addImage({ buffer: it.buf, extension: it.info.ext });
          ws.addImage(id, {
            tl: { col: 4 + k + 0.05, row: row.number - 1 + 0.05 },
            ext: { width: Math.max(1, Math.round(it.info.w * s)), height: Math.max(1, Math.round(it.info.h * s)) },
            editAs: "oneCell"
          });
        } else {
          const cell = row.getCell(5 + k);
          cell.value = `${/pdf/.test(it.f.type || "") ? "PDF" : "图片"}：${it.f.name}${it.buf ? "" : "（文件已丢失）"}`;
          cell.alignment = { vertical: "middle", wrapText: true };
          cell.font = { color: { argb: "FF888888" }, size: 10 };
        }
      });
      styleRow(row, cols);
    });

    const last = ws.addRow(["汇总", yuanNum(sumCents(claims))]);
    last.getCell(2).numFmt = MONEY_FMT;
    styleRow(last, cols, { bold: true });
  }

  return {
    buffer: Buffer.from(await wb.xlsx.writeBuffer()),
    filename: `报销明细_${label}_${people.length}人_${yuanText(totalCents)}元.xlsx`,
    count: rows.length,
    cents: totalCents
  };
}

module.exports = { buildExport, sheetNameFor, imageInfo };
