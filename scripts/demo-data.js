"use strict";
/**
 * 演示 / 测试数据（给老板上线前自己点着看用）
 *
 *   node scripts/demo-data.js seed <发票图片目录>   写入一套测试报销单（图片目录里放几张 jpg，可省略）
 *   node scripts/demo-data.js clear                只清除演示数据（id 以 demo_ 开头的）
 *   node scripts/demo-data.js clear --all          清空全部报销数据（上线前把试用时自己点出来的也一起清掉）
 *
 * 需要跟服务同一份 .env（DATA_DIR），在仓库目录里执行：
 *   set -a; . ./.env; set +a; node scripts/demo-data.js seed /tmp/bx-demo-receipts
 *
 * 直接写库、不走 API：不会给任何人发系统推送，也不需要知道谁的密码。
 * 报销人/审批人从本系统的在职员工里自动挑：当前审批人（还没任命时就是管理员）审批，其他人当报销人；
 * 审批人自己也有几笔，所以谁登录「我的报销」都有内容。所有事由都带【测试】前缀。
 */
const fs = require("fs");
const path = require("path");
const { db, tx, uid, users, FILE_DIR } = require("../server/db");
const A = require("../server/auth");

const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const thisMonth = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
const lastMonth = `${prev.getFullYear()}-${pad(prev.getMonth() + 1)}`;
const daysInLast = new Date(now.getFullYear(), now.getMonth(), 0).getDate();
const day = (month, d) => `${month}-${pad(month === thisMonth ? Math.min(d, now.getDate()) : Math.min(d, daysInLast))}`;
const ts = (ymd, hour) => new Date(`${ymd}T${pad(hour)}:${pad(Math.floor(Math.random() * 60))}:00+08:00`).getTime();

// 参照公司原来手工记的报销表
const TEMPLATES = [
  [lastMonth, 1, "快递费", "14", "收青岛发模板", "approved", ["express"]],
  [lastMonth, 3, "机器配件", "25", "撸子", "approved", []],
  [lastMonth, 4, "快递费", "13", "收青岛发模板", "approved", ["express"]],
  [lastMonth, 7, "快递费", "56", "收天津公司发标和样衣", "approved", ["express", "huolala"]],
  [lastMonth, 8, "机器配件", "5", "刀子", "approved", []],
  [lastMonth, 9, "其他", "100", "安装升降机叉车费", "approved", ["huolala"]],
  [lastMonth, 9, "车费", "15", "去惠锦一厂", "approved", ["taxi"]],
  [lastMonth, 12, "其他", "40", "气泵接头3个、大扫帚1个、小尖嘴1个", "approved", []],
  [lastMonth, 14, "车费", "100", "货拉拉送货至1厂", "approved", ["huolala", "taxi"]],
  [lastMonth, 14, "机器配件", "116", "刀子3把15元、机油1桶70元、肩带压脚1个15元、高低压脚1个16元", "approved", ["parts1"]],
  [lastMonth, 16, "办公用品", "12.3", "双面胶3.5元、记号笔4.8元、圆珠笔4元", "approved", ["office"]],
  [lastMonth, 19, "车费", "30", "去惠锦一厂2趟", "approved", []],
  [lastMonth, 28, "机器配件", "14", "托盘1个", "approved", []],
  [lastMonth, 31, "电费", "1710.78", "电费", "approved", ["power"]],
  [thisMonth, 2, "车费", "15", "去惠锦一厂", "approved", ["taxi"]],
  [thisMonth, 5, "快递费", "20", "", "pending", ["express"]],
  [thisMonth, 6, "机器配件", "14", "小剪刀", "pending", []],
  [thisMonth, 8, "其他", "10", "蚊子药", "rejected", []],
  [thisMonth, 9, "餐费", "68", "陪客户看样衣午饭", "pending", ["office"]],
  [thisMonth, 10, "车费", "45", "去惠锦一厂", "pending", ["taxi"]]
];
const OWN = [   // 每个管理员/主管自己的几笔
  [lastMonth, 20, "车费", "36", "去客户公司送样", "approved", ["taxi"]],
  [thisMonth, 3, "快递费", "22", "寄样衣给客户", "approved", ["express"]],
  [thisMonth, 7, "办公用品", "18.5", "打印纸2包", "pending", ["office"]]
];

function seed(imgDir) {
  const act = users.active();
  if (!act.length) throw new Error("本系统里没有在职员工，先用「新增员工」加几个账号");
  const managers = act.filter(A.isApprover);
  const approvers = managers.length ? managers : [act[0]];
  const staff = act.filter((u) => !A.isApprover(u));
  const submitters = staff.length ? staff : act;
  const imgs = {};
  if (imgDir && fs.existsSync(imgDir)) {
    for (const f of fs.readdirSync(imgDir)) if (/\.jpe?g$/i.test(f)) imgs[f.replace(/\.jpe?g$/i, "")] = path.join(imgDir, f);
  }

  const rows = [];
  const add = (t, submitter, approver) => {
    const [month, d, category, amount, reason, status0, pics] = t;
    const spentOn = day(month, d);
    const self = submitter.id === approver.id;
    const status = self && status0 === "pending" ? "approved" : status0;
    const created = ts(spentOn, 18);
    rows.push({
      id: "demo_" + uid(), submitter, approver, category, cents: Math.round(Number(amount) * 100), spentOn,
      reason: "【测试】" + reason, status, created,
      decided: status === "pending" ? null : created + 86400000 * (1 + Math.floor(Math.random() * 2)),
      rejectReason: status === "rejected" ? "私人用品不能报销" : null,
      pics: pics.filter((p) => imgs[p])
    });
  };
  TEMPLATES.forEach((t, i) => {
    const s = submitters[i % submitters.length];
    let a = approvers[i % approvers.length];
    if (a.id === s.id && approvers.length > 1) a = approvers[(i + 1) % approvers.length];
    add(t, s, a);
  });
  approvers.forEach((m, i) => {
    const other = approvers.length > 1 ? approvers[(i + 1) % approvers.length] : m;
    OWN.forEach((t) => add(t, m, other));
  });

  tx(() => {
    for (const r of rows) {
      const files = r.pics.map((p) => {
        const id = uid() + ".jpg";
        fs.mkdirSync(path.join(FILE_DIR, r.id), { recursive: true });
        fs.copyFileSync(imgs[p], path.join(FILE_DIR, r.id, id));
        return { id, name: p + ".jpg", type: "image/jpeg", size: fs.statSync(imgs[p]).size };
      });
      db.prepare(`INSERT INTO claims(id,user_id,user_name,approver_id,approver_name,category,amount_cents,spent_on,reason,files,status,reject_reason,created_at,decided_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        // 待审批的还没有审批人（提交给所有审批人），审批过的才记是谁批的
        .run(r.id, r.submitter.id, r.submitter.name, r.status === "pending" ? "" : r.approver.id, r.status === "pending" ? "" : r.approver.name,
          r.category, r.cents, r.spentOn, r.reason, JSON.stringify(files), r.status, r.rejectReason, r.created, r.decided);
      if (r.status === "pending") {
        for (const a of approvers) {
          if (a.id === r.submitter.id) continue;
          db.prepare("INSERT INTO notifications(id,user_id,claim_id,text,created_at) VALUES(?,?,?,?,?)")
            .run("demo_" + uid(), a.id, r.id, `【测试】${r.submitter.name} 提交了报销：${r.category} ¥${(r.cents / 100).toFixed(2)}，等待审批`, r.created);
        }
      }
    }
    db.prepare("INSERT INTO settlements(id,settled_by,settled_by_name,payees,claim_count,amount_cents,created_at) VALUES(?,?,?,?,?,?,?)")
      .run("demo_" + uid(), approvers[0].id, approvers[0].name, "【测试】上个月的结清记录示例", 6, 38650, Date.now() - 20 * 86400000);
  });
  const by = (s) => rows.filter((r) => r.status === s).length;
  console.log(`已写入演示数据：${rows.length} 笔（已通过 ${by("approved")}、待审批 ${by("pending")}、已驳回 ${by("rejected")}），` +
    `涉及 ${new Set(rows.map((r) => r.submitter.id)).size} 位报销人、${approvers.length} 位审批人，发票图片 ${rows.reduce((s, r) => s + r.pics.length, 0)} 张`);
}

function clear(all) {
  const where = all ? "1=1" : "id LIKE 'demo\\_%' ESCAPE '\\'";
  const ids = db.prepare(`SELECT id FROM claims WHERE ${where}`).all().map((r) => r.id);
  tx(() => {
    db.prepare(`DELETE FROM claims WHERE ${where}`).run();
    if (all) {
      db.prepare("DELETE FROM notifications").run();
      db.prepare("DELETE FROM settlements").run();
    } else {
      db.prepare("DELETE FROM notifications WHERE id LIKE 'demo\\_%' ESCAPE '\\' OR claim_id LIKE 'demo\\_%' ESCAPE '\\'").run();
      db.prepare("DELETE FROM settlements WHERE id LIKE 'demo\\_%' ESCAPE '\\'").run();
    }
  });
  for (const id of ids) fs.rmSync(path.join(FILE_DIR, id), { recursive: true, force: true });
  if (all) for (const d of fs.readdirSync(FILE_DIR)) fs.rmSync(path.join(FILE_DIR, d), { recursive: true, force: true });
  console.log(`已清除 ${ids.length} 笔报销单${all ? "（全部数据，含通知和结清记录）" : "（仅演示数据）"}`);
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "seed") seed(arg);
else if (cmd === "clear") clear(arg === "--all");
else { console.log("用法：node scripts/demo-data.js seed [图片目录] | clear [--all]"); process.exit(1); }
