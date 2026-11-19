#!/bin/bash
# Build dsh-super-injector: compile src/ → lib/.
#
# 本机三处实证教训（2026-10-14，别改回去）：
#   ① 依赖链接必须指向「宿主安装副本」，不能指向源码目录：源码只有 .ts、没有 lib/，
#      而 tsc 只需要类型，于是构建会「成功」、node 运行时才 ERR_MODULE_NOT_FOUND。
#   ② tsc 与 checkout 解耦：本机没有哪个稳定 checkout 带 node_modules/.bin/tsc
#      （~/dsh-local 与 refs 源码快照都没有 node_modules）。tsc 只是编译工具，从别处找。
#   ③ CHECKOUT 只剩「从 .pnpm 找 @standard-schema/spec」一个用途，找不到不再阻塞构建。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# ── CHECKOUT（可选）─────────────────────────────────────────────────────────
CHECKOUT="${DSH_CHECKOUT:-}"
if [ -z "$CHECKOUT" ] || [ ! -d "$CHECKOUT/packages" ]; then
  CHECKOUT=""
  echo "build: 未定位到 dsh checkout（可选，仅影响 @standard-schema/spec 的解析）" >&2
fi

# ── 宿主安装副本：依赖链接的唯一来源（必须有 lib/）──────────────────────────
NPM_ROOT="$(npm root -g 2>/dev/null || true)"
HOST_NM="${DSH_HOST_NODE_MODULES:-}"
if [ -z "$HOST_NM" ]; then
  for candidate in "$NPM_ROOT/@deepseek-ai/dsh/node_modules" \
                   "$HOME/.local/lib/node_modules/@deepseek-ai/dsh/node_modules" \
                   "$HOME/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules"; do
    if [ -n "$candidate" ] && [ -d "$candidate/@deepseek-ai/cordis/lib" ]; then HOST_NM="$candidate"; break; fi
  done
fi
if [ -z "$HOST_NM" ] || [ ! -d "$HOST_NM/@deepseek-ai/cordis/lib" ]; then
  echo "build: cannot locate the installed dsh node_modules (set DSH_HOST_NODE_MODULES)" >&2
  exit 1
fi

# ── tsc 探测（与 checkout 解耦；DSH_TSC 优先）────────────────────────────────
TSC="${DSH_TSC:-}"
if [ -z "$TSC" ]; then
  for c in "$CHECKOUT/node_modules/.bin/tsc" \
           "$HOST_NM/.bin/tsc" \
           "$NPM_ROOT/typescript/bin/tsc" \
           "$NPM_ROOT/.bin/tsc"; do
    if [ -n "$c" ] && [ -x "$c" ]; then TSC="$c"; break; fi
    if [ -n "$c" ] && [ -f "$c.cmd" ]; then TSC="$c.cmd"; break; fi
  done
fi
if [ -z "$TSC" ]; then
  # 兜底：常见插件/装配目录里找一份 typescript（本机 builtin-browser 就自带一份）
  for c in "$HOME"/.dsh-lab-plugins/*/node_modules/.bin/tsc \
           "$HOME"/.dsh-web-lab/profiles/*/node_modules/.bin/tsc \
           "${DSH_HOME:-}"/profiles/*/node_modules/.bin/tsc; do
    if [ -x "$c" ]; then TSC="$c"; break; fi
  done
fi
if [ -z "$TSC" ]; then
  echo "build: tsc not found（设 DSH_TSC 指向 tsc 可执行文件）" >&2
  exit 1
fi

link_host_pkg() {
  local target="$HOST_NM/$2"
  if [ ! -d "$target" ]; then
    echo "build: host dependency missing: $target" >&2
    exit 1
  fi
  case "$2" in
    @types/*) : ;;   # 纯类型包没有 lib/
    *) if [ ! -d "$target/lib" ]; then
         echo "build: host dependency has no lib/: $target（是不是误指向了源码目录？）" >&2
         exit 1
       fi ;;
  esac
  node -e "
    const fs = require('fs');
    const path = require('path');
    const link = path.resolve(process.argv[1]);
    const target = path.resolve(process.argv[2]);
    fs.rmSync(link, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  " "node_modules/$1" "$target"
}

echo "=== Linking build dependencies (host: $HOST_NM) ==="
mkdir -p node_modules/@deepseek-ai
node -e "const fs=require('fs');fs.rmSync('node_modules/@standard-schema',{recursive:true,force:true})"
link_host_pkg cordis @deepseek-ai/cordis
link_host_pkg cosmokit @deepseek-ai/cosmokit
link_host_pkg schemastery @deepseek-ai/schemastery
link_host_pkg @deepseek-ai/dsh-tools @deepseek-ai/dsh-tools
link_host_pkg @deepseek-ai/dsh-system-prompt @deepseek-ai/dsh-system-prompt
link_host_pkg @deepseek-ai/cordis-plugin-loader @deepseek-ai/cordis-plugin-loader
# @types/node（编译类型）。缺这一步会报 TS2688，而 tsc 默认仍会 emit——
# 于是产物「看起来构建成功」而类型检查实际没跑，属静默失效点，故补齐（与模板一致）。
link_host_pkg @types/node @types/node

STD_SCHEMA=""
if [ -n "$CHECKOUT" ]; then
  STD_SCHEMA="$(find "$CHECKOUT/node_modules/.pnpm" -maxdepth 1 -type d -iname '@standard-schema+spec@*' 2>/dev/null | head -1 || true)"
fi
if [ -n "$STD_SCHEMA" ]; then
  node -e "
    const fs = require('fs');
    const path = require('path');
    fs.rmSync('node_modules/@standard-schema', { recursive: true, force: true });
    fs.mkdirSync('node_modules/@standard-schema', { recursive: true });
    fs.symlinkSync(path.resolve(process.argv[1]), path.resolve('node_modules/@standard-schema/spec'), process.platform === 'win32' ? 'junction' : 'dir');
  " "$STD_SCHEMA/node_modules/@standard-schema/spec"
else
  echo "build: @standard-schema/spec not found; skipLibCheck should cover it" >&2
fi

echo "=== Compiling src → lib (tsc $("$TSC" --version)) ==="
"$TSC" -p tsconfig.json

echo "=== Build complete ==="
ls -la lib/ lib/types/ 2>/dev/null
