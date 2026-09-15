"use strict";
const express = require("express");
const path = require("path");
const api = require("./routes");   // 加载时会打开数据库（报销库 + 本系统自己的员工表），找不到就直接启动失败

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use("/api", api);

// 前端静态资源（电脑浏览器 / 手机网页 / 装到主屏的 PWA 共用一套，挂法跟跟单、计件系统一致）
const PUBLIC = path.join(__dirname, "..", "public");
// Service Worker 和 manifest 不能被缓存，否则前端更新推不下去
app.get(["/sw.js", "/manifest.webmanifest"], (req, res, next) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  next();
});
app.use(express.static(PUBLIC));
app.get(/^\/(?!api).*/, (req, res) => res.sendFile(path.join(PUBLIC, "index.html")));

app.use((err, req, res, next) => {
  // multer 的上传限制错误（文件太大/太多）是用户能看懂并自己改正的，按 400 返回
  if (err && err.name === "MulterError") {
    const msg = err.code === "LIMIT_FILE_SIZE" ? "单个文件不能超过 25MB"
      : err.code === "LIMIT_FILE_COUNT" ? "一次最多上传 60 个文件" : "上传失败：" + err.message;
    return res.status(400).json({ error: msg });
  }
  if (err && err.type === "entity.parse.failed") return res.status(400).json({ error: "请求格式不对" });
  if (!err.status || err.status >= 500) console.error(err);
  res.status(err.status || 500).json({ error: err.status && err.status < 500 ? err.message : "服务器出错" });
});

const PORT = process.env.PORT || 3002;
app.listen(PORT, () => console.log(`报销系统已启动： http://localhost:${PORT}`));
