#!/usr/bin/env bash
# sync-back.sh —— 把开源副本（单真源）同步回本机装配目录。
#
# 方向是单向的：~/dsh-plugin-defense → ~/dsh-local/packages。
# 只同步代码与文档，不碰对方的 .git / node_modules / *.bak。
# 刻意不用 --delete：装配目录里的本地备份与临时产物不在同步范围内，
# 误删它们比留在原地更危险。
#
# 用法：bash sync-back.sh [--dry-run]
set -euo pipefail

SRC="${SRC:-$HOME/dsh-plugin-defense/packages}"
DST="${DST:-$HOME/dsh-local/packages}"
DRY="${1:-}"

declare -A MAP=(
  [supervisor]=dsh-local-supervisor
  [injector]=dsh-super-injector
  [selfcheck]=dsh-selfcheck
  [protocol-layer]=dsh-protocol-layer
)

RSYNC_OPTS=(-a --exclude='.git' --exclude='node_modules' --exclude='*.bak' --exclude='*.bak-*' --exclude='*.map')
[ "$DRY" = "--dry-run" ] && RSYNC_OPTS+=(--dry-run --itemize-changes)

for src_name in "${!MAP[@]}"; do
  dst_name="${MAP[$src_name]}"
  src_dir="$SRC/$src_name"
  dst_dir="$DST/$dst_name"

  if [ ! -d "$src_dir" ]; then
    echo "跳过 $src_name：源目录不存在"
    continue
  fi
  if [ ! -d "$dst_dir" ]; then
    echo "跳过 $dst_name：目标目录不存在"
    continue
  fi

  echo "── $src_name → $dst_name"
  rsync "${RSYNC_OPTS[@]}" "$src_dir/" "$dst_dir/"

  # protocol-layer 的 src/ 与 build/ 在开源副本里已删（与 lib 逐字节重复）。
  # 目标侧若还在，build --apply 会用旧 src 覆盖 lib，把修复抹掉 —— 所以一并清除。
  if [ "$src_name" = "protocol-layer" ] && [ ! -d "$src_dir/src" ]; then
    for stale in src build; do
      if [ -e "$dst_dir/$stale" ]; then
        echo "   清除过期冗余：$dst_name/$stale（开源副本已移除）"
        [ "$DRY" != "--dry-run" ] && rm -rf "$dst_dir/$stale"
      fi
    done
  fi
done

echo
if [ "$DRY" = "--dry-run" ]; then
  echo "以上为 dry-run，未写入任何文件。"
else
  echo "同步完成。装配目录各包仍是独立 git 仓库，回滚照旧走 git checkout。"
fi
