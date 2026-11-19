@echo off
REM ═══════════════════════════════════════════════════════════════════
REM 安全模式启动 —— 兼容入口（已改为无条件转发）
REM
REM 【2026-09-19 修正】原实现只做两件事：set DSH_SAFE_MODE=1，然后 dsh web。
REM   它依赖 profile\cordis.patch.yml 里的
REM       disabled: !!js "process.env.DSH_SAFE_MODE === '1'"
REM   在启动时求值来冻结插件。但该条件表达式已从 profile 中移除
REM   （实测现 patch 内 `!!js` 与 `DSH_SAFE_MODE` 均零命中）。
REM   后果：旧实现实际等价于「普通 dsh web」—— 一个插件都不会被冻结，
REM   却让人以为已经进了安全模式。这是危险的误导，故修正。
REM
REM 现行机制：官方 --patch overlay（见 safe.cmd / safe-mode.yml）
REM   dsh --profile web --patch "E:\dsh-local\safe-mode.yml"
REM   30 条纯静态 disabled: true；不修改任何 profile 配置；
REM   退出只需 Ctrl+C，下次正常 dsh web 即回到完整模式。
REM   想查看实际冻结了哪些：追加 --dump-config
REM ═══════════════════════════════════════════════════════════════════
echo [safe-mode] 本脚本已改为转发到 safe.cmd（旧的 DSH_SAFE_MODE 机制已废弃）
call "%~dp0safe.cmd" %*
