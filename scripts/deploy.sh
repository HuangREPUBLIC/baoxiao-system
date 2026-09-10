#!/usr/bin/env bash
#
# 在【服务器上】跑的部署脚本：备份报销库 → 更新代码 → 装依赖 → 重启 → 健康检查。
# 任何一步失败就停下；服务起不来会自动把代码回滚到部署前的 commit。
# 做法跟计件跟踪 scripts/deploy.sh 一致。
#
#   用法（在服务器上，仓库目录里执行）：
#     ./scripts/deploy.sh                      # 从 origin 拉（需要能连上 GitHub）
#     ./scripts/deploy.sh /tmp/xxx.bundle      # 从 git bundle 拉（服务器连不上 GitHub 时用）
#
#   服务器在国内连 github.com 常超时，可以在本机打 bundle 传上去：
#     git bundle create /tmp/baoxiao.bundle <服务器当前commit>..main
#     scp /tmp/baoxiao.bundle daka-prod:/tmp/
#
set -euo pipefail

BUNDLE="${1:-}"
SERVICE="baoxiao"
BACKUP_DIR="/root/backups"

cd "$(dirname "$0")/.."
PORT="$(grep -E '^PORT=' .env 2>/dev/null | cut -d= -f2 | tr -d '\r' || true)"
HEALTH_URL="http://localhost:${PORT:-3002}/"
DATA_DIR="$(grep -E '^DATA_DIR=' .env 2>/dev/null | cut -d= -f2 | tr -d '\r' || true)"
DATA_DIR="${DATA_DIR:-$(pwd)/data}"

echo "▸ 仓库：$(pwd)"
echo "▸ 当前版本：$(git log --oneline -1)"
OLD_REV="$(git rev-parse HEAD)"

# ---------- 1. 备份报销库 ----------
# 用 SQLite 的 VACUUM INTO 做一致性快照（服务在跑也安全）。发票图片不备份：结清后本来就要删。
mkdir -p "$BACKUP_DIR"
if [ -f "$DATA_DIR/baoxiao.db" ]; then
  BACKUP="$BACKUP_DIR/${SERVICE}-$(date +%Y%m%d-%H%M%S).db"
  echo "▸ 备份数据库 → $BACKUP"
  node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1]);d.exec("VACUUM INTO \x27"+process.argv[2].replace(/\x27/g,"\x27\x27")+"\x27");d.close()' \
    "$DATA_DIR/baoxiao.db" "$BACKUP"
  gzip "$BACKUP"
  BACKUP="$BACKUP.gz"
  echo "  $(du -h "$BACKUP" | cut -f1)"
  ls -1t "$BACKUP_DIR/${SERVICE}-"*.db.gz 2>/dev/null | tail -n +11 | xargs -r rm --
else
  BACKUP=""
  echo "▸ 还没有数据库（首次部署），跳过备份"
fi

# ---------- 2. 更新代码 ----------
if [ -n "$BUNDLE" ]; then
  echo "▸ 从 bundle 更新：$BUNDLE"
  git bundle verify "$BUNDLE" >/dev/null
  git pull --ff-only "$BUNDLE" main
else
  echo "▸ 从 origin 更新"
  git pull --ff-only origin main
fi
NEW_REV="$(git rev-parse HEAD)"
if [ "$OLD_REV" = "$NEW_REV" ]; then
  echo "▸ 代码没有变化，跳过依赖安装与重启"
  exit 0
fi
echo "▸ 新版本：$(git log --oneline -1)"

# ---------- 3. 依赖 / 重启 ----------
echo "▸ 安装依赖"
npm install --omit=dev
echo "▸ 重启 $SERVICE"
systemctl restart "$SERVICE"

# ---------- 4. 健康检查 ----------
echo -n "▸ 健康检查 "
for _ in $(seq 1 15); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$HEALTH_URL" || true)"
  if [ "$CODE" = "200" ]; then
    echo "→ 200 ✓"
    echo "✓ 部署完成：${OLD_REV:0:7} → ${NEW_REV:0:7}"
    echo "  代码回滚：git reset --hard $OLD_REV && npm install --omit=dev && systemctl restart $SERVICE"
    [ -n "$BACKUP" ] && echo "  数据回滚：systemctl stop $SERVICE && gunzip -c $BACKUP > $DATA_DIR/baoxiao.db && rm -f $DATA_DIR/baoxiao.db-wal $DATA_DIR/baoxiao.db-shm && systemctl start $SERVICE"
    exit 0
  fi
  echo -n "."
  sleep 2
done

echo " → 失败（最后一次 HTTP $CODE）"
echo "✗ 服务起不来，自动把代码回滚到 ${OLD_REV:0:7}" >&2
git reset --hard "$OLD_REV"
npm install --omit=dev
systemctl restart "$SERVICE"
echo "  排查：journalctl -u $SERVICE -n 50 --no-pager" >&2
exit 1
