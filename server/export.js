"use strict";
/**
 * 月底导出：一个 zip，里面是
 *   报销明细_2026年8月.xlsx   —— 「汇总」页（每人笔数/金额/各类别金额 + 合计），外加每人一页明细
 *                               （日期 | 金额 | 类别 | 描述 | 审批人 | 发票文件），末行是「汇总」
 *   发票/张三/2026-08-01_车费_45.00元_1-1.jpg …… 所有发票照片按人分文件夹
 * 明细页的列跟公司原来手工记的报销表一致（日期、金额、类别、描述、汇总）。
 */
const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");
const { FILE_DIR } = require("./db");
const { createZip } = require("./zip");

const MONEY_FMT = "#,##0.00";
const DATE_FMT = 'yyyy"年"m"月"d"日"';

const yuanNum = (cents) => Math.round(cents) / 100;
const yuanText = (cents) => (cents / 100).toFixed(2);
// Excel 日期序列号（1900 日期系统），直接用 UTC 算，不受服务器时区影响
const excelDate = (ymd) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000;
};
const filesOf = (r) => { try { return JSON.parse(r.files || "[]"); } catch (e) { return []; } };
// 文件/文件夹名里不能出现的字符
const safeName = (s) => String(s || "").replace(/[\\/:*?"<>|\r\n\t]/g, "_").trim() || "未命名";

// Excel 工作表名：≤31 字符、不能含 \/?*[]:、不能以单引号开头结尾、不能叫 History，
// 而且不区分大小写地不能重名（SheetJS 允许 "Tom"/"tom" 并存，但 Excel 打开会报要修复）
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

function setCell(ws, addr, v, z) {
  ws[addr] = typeof v === "number" ? { t: "n", v, z } : { t: "s", v: String(v) };
}

/** rows: 已通过的报销单（数据库原始行）。返回 { buffer, filename, count, cents } */
function buildExport(rows) {
  const byUser = new Map();
  for (const r of rows) {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, { id: r.user_id, name: r.user_name, claims: [] });
    byUser.get(r.user_id).claims.push(r);
  }
  const people = [...byUser.values()].sort((a, b) => a.name.localeCompare(b.name, "zh"));
  // 两个不同的人同名时，发票文件夹后面带上账号尾号区分，免得解压时互相覆盖
  const nameCount = {};
  people.forEach((p) => { nameCount[p.name] = (nameCount[p.name] || 0) + 1; });
  const categories = [...new Set(rows.map((r) => r.category))];
  const totalCents = rows.reduce((s, r) => s + r.amount_cents, 0);
  const label = monthLabel(rows);

  const wb = XLSX.utils.book_new();
  const zipEntries = [];
  const usedSheetNames = new Set(["汇总"]);

  /* ---- 汇总页 ---- */
  const sum = {};
  const header = ["报销人", "笔数", "金额", ...categories];
  header.forEach((h, c) => setCell(sum, XLSX.utils.encode_cell({ r: 0, c }), h));
  people.forEach((p, i) => {
    const r = i + 1;
    const cents = p.claims.reduce((s, x) => s + x.amount_cents, 0);
    setCell(sum, XLSX.utils.encode_cell({ r, c: 0 }), p.name);
    setCell(sum, XLSX.utils.encode_cell({ r, c: 1 }), p.claims.length, "0");
    setCell(sum, XLSX.utils.encode_cell({ r, c: 2 }), yuanNum(cents), MONEY_FMT);
    categories.forEach((cat, k) => {
      const cc = p.claims.filter((x) => x.category === cat).reduce((s, x) => s + x.amount_cents, 0);
      if (cc) setCell(sum, XLSX.utils.encode_cell({ r, c: 3 + k }), yuanNum(cc), MONEY_FMT);
    });
  });
  const lastSum = people.length + 1;
  setCell(sum, XLSX.utils.encode_cell({ r: lastSum, c: 0 }), "合计");
  setCell(sum, XLSX.utils.encode_cell({ r: lastSum, c: 1 }), rows.length, "0");
  setCell(sum, XLSX.utils.encode_cell({ r: lastSum, c: 2 }), yuanNum(totalCents), MONEY_FMT);
  categories.forEach((cat, k) => {
    const cc = rows.filter((x) => x.category === cat).reduce((s, x) => s + x.amount_cents, 0);
    setCell(sum, XLSX.utils.encode_cell({ r: lastSum, c: 3 + k }), yuanNum(cc), MONEY_FMT);
  });
  sum["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: lastSum, c: header.length - 1 } });
  sum["!cols"] = header.map((h, i) => ({ wch: i === 0 ? 12 : i === 1 ? 6 : 12 }));
  XLSX.utils.book_append_sheet(wb, sum, "汇总");

  /* ---- 每人明细页 + 发票文件 ---- */
  for (const p of people) {
    const claims = p.claims.slice().sort((a, b) => a.spent_on.localeCompare(b.spent_on) || a.created_at - b.created_at);
    const ws = {};
    ["日期", "金额", "类别", "描述", "审批人", "发票文件"].forEach((h, c) => setCell(ws, XLSX.utils.encode_cell({ r: 0, c }), h));
    const folder = `发票/${safeName(p.name)}${nameCount[p.name] > 1 ? "_" + safeName(p.id).slice(-4) : ""}`;
    claims.forEach((x, i) => {
      const r = i + 1;
      const names = filesOf(x).map((f, k) => {
        const ext = path.extname(f.id) || ".jpg";
        const name = `${x.spent_on}_${safeName(x.category)}_${yuanText(x.amount_cents)}元_${i + 1}-${k + 1}${ext}`;
        const abs = path.join(FILE_DIR, x.id, f.id);
        if (fs.existsSync(abs)) zipEntries.push({ name: `${folder}/${name}`, data: fs.readFileSync(abs) });
        return name;
      });
      setCell(ws, XLSX.utils.encode_cell({ r, c: 0 }), excelDate(x.spent_on), DATE_FMT);
      setCell(ws, XLSX.utils.encode_cell({ r, c: 1 }), yuanNum(x.amount_cents), MONEY_FMT);
      setCell(ws, XLSX.utils.encode_cell({ r, c: 2 }), x.category);
      setCell(ws, XLSX.utils.encode_cell({ r, c: 3 }), x.reason || "");
      setCell(ws, XLSX.utils.encode_cell({ r, c: 4 }), x.approver_name);
      setCell(ws, XLSX.utils.encode_cell({ r, c: 5 }), names.join("、"));
    });
    const last = claims.length + 1;
    setCell(ws, XLSX.utils.encode_cell({ r: last, c: 0 }), "汇总");
    setCell(ws, XLSX.utils.encode_cell({ r: last, c: 1 }), yuanNum(claims.reduce((s, x) => s + x.amount_cents, 0)), MONEY_FMT);
    ws["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: last, c: 5 } });
    ws["!cols"] = [{ wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 36 }, { wch: 10 }, { wch: 44 }];
    XLSX.utils.book_append_sheet(wb, ws, sheetNameFor(p.name, usedSheetNames));
  }

  const xlsxBuf = XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true });
  zipEntries.unshift({ name: `报销明细_${label}.xlsx`, data: xlsxBuf });
  return {
    buffer: createZip(zipEntries),
    filename: `报销_${label}_${people.length}人_${yuanText(totalCents)}元.zip`,
    count: rows.length,
    cents: totalCents
  };
}

module.exports = { buildExport, sheetNameFor };
