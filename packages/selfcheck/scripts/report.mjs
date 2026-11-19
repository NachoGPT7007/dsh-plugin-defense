/**
 * 离线只读报告 —— 对当前 DSH_HOME 跑一遍全部检查项并打印。
 *
 * 与宿主里调用 `selfcheck` 工具走的是同一套逻辑（同 runChecks / renderReport），
 * 区别只是不需要宿主在场。用途：排查、回归、CI。
 *
 * 用法：
 *   node scripts/report.mjs                 # 扫 $DSH_HOME/profiles
 *   node scripts/report.mjs <profiles 目录> # 扫指定目录
 *
 * 只读：不写任何文件（连状态文件都不写）。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { pidAlive, renderReport, runChecks } from '../lib/index.js'
import { CHECKS } from '../lib/checks/index.js'

const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const argument = process.argv[2]
const pluginsRoot = typeof argument === 'string' && argument !== '' ? argument : join(home, 'profiles')

const context = { name: 'dsh-selfcheck', home, pluginsRoot, statePath: '', pidAlive }
const { findings, counts } = runChecks(context)

console.log(
  renderReport({
    plugin: 'dsh-selfcheck',
    version: 1,
    at: new Date().toISOString(),
    trigger: 'cli',
    checks: CHECKS.length,
    counts,
    findings,
  }),
)

// 有 error 时用非零退出码，便于脚本化判定。
process.exit(counts.error > 0 ? 2 : 0)
