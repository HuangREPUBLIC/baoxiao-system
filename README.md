# 费用报销（baoxiao.glorytianjin.com）

员工随手记一笔报销（金额 / 类别 / 日期 / 事由 / 发票照片），提交后由管理员审批；
月底在「月底统计」里按人看已通过的金额，点「已报销」确认，再选择要不要把记录和发票图片删掉，不长期占空间。

手机、电脑通用，可以装到手机主屏当 App 用（PWA），写法跟「跟单系统」「计件跟踪」一致。

## 功能

- **登录**：手机号 + 密码，账号直接读「跟单系统」的员工表（只读），不用另建账号；改密码、增删员工仍在跟单系统里做。
- **记一笔**：金额、类别（车费 / 快递费 / 机器配件 / 电费 / 餐费 / 办公用品 / 其他）、日期、事由、审批人；发票图片或 PDF 张数不限。
  手机上拍照、相册分开两个入口；电脑上可拖拽或 Ctrl+V 粘贴截图。大图片前端自动压缩到长边 2000px。
- **审批**：待审批列表，点缩略图放大查看（双指缩放 / 双击放大，跟跟单系统同一套），通过 / 驳回（可写原因）/ 全部通过。
- **通知**：站内通知 + 系统推送（有人提交给你、你的单通过/驳回、已报销到账）。
  iPhone 需要先「添加到主屏幕」从桌面图标打开才能收推送；微信内置浏览器不支持推送。
- **月底统计**：按月份筛选，合计金额、类别彩条、按人小计与明细；另有多少笔待审批没算进来会提示。
- **已报销**：按人或全部点「已报销」确认，单子标记为已报销；接着问要不要删除这批记录和发票图片
  （删了不占空间；选保留的，以后在「结清记录」里也能删）。确认时会核对每笔的版本号，页面上的数据过期了会要求刷新。
- **导出明细**：月底统计页点「导出明细」，把当前显示的单子导出成 zip，里面是 `报销明细_2026年8月.xlsx`（「汇总」页 + 每人一页明细）和 `发票/姓名/…jpg`，不影响任何数据。
### 权限

| 谁 | 能做什么 |
| --- | --- |
| 所有员工 | 提交报销（不用选审批人）；看、改、删自己未通过的单。看不到「审批」「统计」 |
| 审批人（固定职位，`.env` 的 `APPROVER_ROLES`，默认只有管理员 `admin`） | 审批所有人的单、月底统计、确认已报销、删除报销记录；自己提交的直接算通过 |

## 本地开发

```bash
npm install
npm run dev          # 默认读 ../daka-system/data/daka.db，端口 3002
npm test             # 端到端 API 测试（临时目录 + 假的跟单库，不碰真实数据）
```

改图标：`python3 scripts/make_icons.py`（需要 Pillow）。改前端后记得把 `public/sw.js` 里的 `CACHE` 版本号加一。

## 部署（跟跟单系统同一台服务器）

1. 服务器上放到 `/root/baoxiao-system`（服务器连不上 GitHub，用 git bundle 传），`npm install --omit=dev`
2. `cp .env.example .env`，`GENDAN_DB` 必须指向跟单系统**正在用的**库：
   跟单系统的 systemd 里设了 `DATA_DIR=/var/lib/daka`，所以是 `/var/lib/daka/daka.db`
   （仓库里的 `/root/daka-system/data/daka.db` 是旧文件，别指向它）
3. `cp deploy/baoxiao.service /etc/systemd/system/`，`systemctl daemon-reload && systemctl enable --now baoxiao`
4. 服务器的 80/443 是 Caddy：把 `deploy/Caddyfile.baoxiao` 追加到 Caddyfile，`caddy validate` 后 `systemctl reload caddy`，
   证书 Caddy 自动签（PWA 安装和推送必须 HTTPS）
5. 以后更新：`./scripts/deploy.sh /tmp/baoxiao.bundle`，会先备份报销库、失败自动回滚

## 数据

- `data/baoxiao.db`：报销单、结清记录、通知、推送订阅（SQLite）
- `data/bx_files/<报销单id>/`：发票文件，结清或删除报销单时一起删
- 通知自动清理：已读留 30 天，最多留 90 天
- 金额一律按「分」存整数，避免小数误差
