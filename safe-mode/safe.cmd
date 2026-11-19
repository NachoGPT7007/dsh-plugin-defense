@echo off
REM ═══════════════════════════════════════════════════════════════════
REM 安全模式启动 —— 官方 --patch 机制，不修改 profile 配置
REM
REM 效果：冻结增强/装饰插件，只保留最低限度可用集
REM   本体 dsh-base/dsh-web-app · UI 核心 web-ui-compat/settings/i18n
REM   修复入口 dsh-market + web-ui-market/plugin-manager
REM   监督层 dsh-super-injector + dsh-local-supervisor
REM   本地层 optimized-package / automanager / chatbot
REM
REM 退出：Ctrl+C。下次正常 `dsh web` 即回到完整模式（overlay 不参与装配）。
REM 想验证冻结了哪些：dsh --profile web --patch "E:\dsh-local\safe-mode.yml" --dump-config
REM ═══════════════════════════════════════════════════════════════════
REM ── 批次 5：环境变量判据 ─────────────────────────────────────────────
REM injector 据此跳过 autoRestore 与 watch 自动重载。没有它的话，注入清单
REM （~/.dsh/super-injector/registry.json）里的插件会在启动后被重新装回，
REM 安全模式对「注入通道」完全失效（inject() 内部会清 disabled）。
set DSH_LOCAL_SAFE_MODE=1
REM ── 批次 5：环境变量判据 ─────────────────────────────────────────────
REM injector 据此跳过 autoRestore 与 watch 自动重载。没有它的话，注入清单
REM （~/.dsh/super-injector/registry.json）里的插件会在启动后被重新装回，
REM 安全模式对「注入通道」完全失效（inject() 内部会清 disabled）。
set DSH_LOCAL_SAFE_MODE=1
dsh --profile web --patch "E:\dsh-local\safe-mode.yml" %*
