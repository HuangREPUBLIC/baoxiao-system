"use strict";
/**
 * 极简 zip 打包（只打包不压缩）。导出的内容是 xlsx（本身就是压缩包）和发票照片（jpg 已经压缩过），
 * 再压一遍几乎不省空间，所以用"存储"模式就够了，也免得为这点功能引入一个带安全公告的 zip 库。
 * 文件名按 UTF-8 写并打上 UTF-8 标记位，中文文件夹/文件名在电脑、手机上解压都不会乱码。
 */
const zlib = require("zlib");

// Node 22.2+ 自带 zlib.crc32；老版本退回查表实现
const crc32 = typeof zlib.crc32 === "function" ? (buf) => zlib.crc32(buf) >>> 0 : (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return (buf) => {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  };
})();

function dosDateTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}

/** entries: [{ name: "发票/张三/1.jpg", data: Buffer }] → zip 文件 Buffer */
function createZip(entries) {
  // 恰好 0xFFFF 在 zip 格式里表示"去看 ZIP64 扩展"，所以要从这里就拦住
  if (entries.length >= 0xFFFF) throw new Error("文件太多，无法打包，请分人导出");
  const { time, date } = dosDateTime(new Date());
  const UTF8_FLAG = 0x0800;
  const parts = [], central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const data = e.data;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);            // 解压所需版本 2.0
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(0, 8);             // 存储，不压缩
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(UTF8_FLAG, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(time, 12);
    cen.writeUInt16LE(date, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);         // 其余字段（额外字段/注释/属性）均为 0
    central.push(cen, name);

    offset += local.length + name.length + data.length;
    if (offset > 0xFFFFFFFF) throw new Error("导出文件超过 4GB，请分人导出");
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

module.exports = { createZip, crc32 };
