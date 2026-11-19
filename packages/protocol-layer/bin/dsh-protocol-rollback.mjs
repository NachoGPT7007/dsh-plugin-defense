#!/usr/bin/env node
/**
 * dsh-protocol-rollback —— 协议层**带外回退 CLI**（批次 3）
 *
 * 定位：DSH **起不来**时的唯一救火入口。
 *   · 纯 node、**零依赖**：只 import node: 内置模块与同包的 ../lib/rollback.js；
 *   · **不 import 任何 DSH 包**，因此 DSH 装坏了、起不来、插件全炸，本工具照跑；
 *   · 只读子命令（list / plan / verify / doctor）不写任何文件。
 *
 * 子命令：
 *   snapshot [--label pre-upgrade]   建立还原点
 *   list                             列出现有还原点
 *   plan    --to <id>                只读：输出差异报告（要改哪些文件 / 退哪些版本）
 *   apply   --to <id> --yes [--install]  执行回退（强制先 plan；写前备份 + 原子写）
 *   verify  --to <id>                六项全量等效比对
 *   doctor                           当前状态 vs 最近还原点
 *
 * 通用参数：
 *   --dsh-home <dir>   覆盖 DSH_HOME（缺省 env DSH_HOME 或 ~/.dsh）
 *   --profile <dir>    覆盖 profile 目录（缺省 <DSH_HOME>/profiles/<profile>）
 *   --data-dir <dir>   覆盖**数据根**（缺省 <DSH_HOME>/protocol-layer/profiles/<profile>）
 *   --keep <n>         snapshot 滚动保留份数（缺省 10）
 *   --json             以 JSON 输出（便于脚本消费）
 *
 * profile 解析链（与宿主侧 protocol layer 完全同一套，见 lib/rollback.js resolveProfileName）：
 *   --profile 目录名的 basename → env DSH_PROFILE → 'web' 兜底。
 * 数据文件读路径：新路径优先，新路径缺席而旧根 `<DSH_HOME>/protocol-layer/` 存在时回落读旧根；
 * 写路径一律为新路径（本工具不删、不搬旧数据）。
 *
 * 示例：
 *   node bin/dsh-protocol-rollback.mjs snapshot --label pre-upgrade
 *   node bin/dsh-protocol-rollback.mjs list
 *   node bin/dsh-protocol-rollback.mjs doctor --profile C:/Users/me/.dsh/profiles/desktop
 *   node bin/dsh-protocol-rollback.mjs plan --to 2026-09-23T12-00-00-000Z-pre-upgrade
 *   node bin/dsh-protocol-rollback.mjs apply --to <id> --yes
 *   node bin/dsh-protocol-rollback.mjs verify --to <id>
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  applyRollback,
  doctor,
  listSnapshots,
  planRollback,
  resolvePaths,
  snapshot,
  verifyEquivalent,
} from '../lib/rollback.js'

const USAGE = `dsh-protocol-rollback —— 协议层带外回退 CLI（无需 DSH 运行）

用法：node bin/dsh-protocol-rollback.mjs <子命令> [参数]

子命令：
  snapshot [--label <tag>]        建立还原点（升级前必做）
  list                            列出现有还原点
  plan   --to <id>                只读差异报告（不写任何文件）
  apply  --to <id> --yes          执行回退（强制先 plan；写前备份 + 原子写）
  verify --to <id>                六项全量等效比对（§9.1）
  doctor                          当前状态 vs 最近还原点

通用参数：
  --dsh-home <dir>   DSH_HOME（缺省 env 或 ~/.dsh）
  --profile  <dir>   profile 目录（缺省 <DSH_HOME>/profiles/<profile>）
  --data-dir <dir>   数据根（缺省 <DSH_HOME>/protocol-layer/profiles/<profile>）
  --keep <n>         snapshot 滚动保留份数（缺省 10）
  --json             机器可读输出
`

/** 解析 argv（支持 --k v / --k=v / 布尔开关）。 */
export function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      out._.push(token)
      continue
    }
    const eq = token.indexOf('=')
    if (eq > 2) {
      out[token.slice(2, eq)] = token.slice(eq + 1)
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next
      i += 1
    } else {
      out[key] = true
    }
  }
  return out
}

/** 尽力探测本体版本（仅作快照证据字段；失败返回 null，不影响任何判定）。 */
function detectDshVersion(dshHome) {
  const candidates = [
    process.env.DSH_VERSION,
    process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'package.json') : null,
    join(dshHome, 'upgrade-backup', 'package.json'),
  ].filter((x) => typeof x === 'string' && x !== '')
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof raw?.version === 'string') return raw.version
    } catch {
      /* 下一个候选 */
    }
  }
  return null
}

function optionsFrom(args) {
  return {
    dshHome: typeof args['dsh-home'] === 'string' ? args['dsh-home'] : undefined,
    profileDir: typeof args.profile === 'string' ? args.profile : undefined,
    /** 显式数据根覆盖（批次 4）：与宿主配置项 `dataDir` 同一语义 */
    dataDir: typeof args['data-dir'] === 'string' ? args['data-dir'] : undefined,
  }
}

function printSnapshot(manifest) {
  const lines = [
    `✅ 还原点已建立：${manifest.id}`,
    `   时间    ${manifest.at}${manifest.label ? ` · 标签 ${manifest.label}` : ''}`,
    `   本体    ${manifest.dshVersion ?? '未知'} · 协议层 ${manifest.protocolLayerVersion ?? '未知'} · node ${manifest.node}`,
    `   profile ${manifest.profileDir}`,
    `   数据根  ${manifest.dataDir ?? '（旧快照未记录）'}${manifest.profile === undefined ? '' : `（profile=${manifest.profile}）`}`,
    `   协议层文件 ${manifest.layerFiles.length} 个 · 数据 ${manifest.dataFiles.length} 个 · 装配声明 ${manifest.assemblyFiles.length} 个`,
    `   插件 ${manifest.packages.length} 个（其中不可重取渠道存档 ${manifest.archivedPackages.length} 个）`,
    `   指纹 ${Object.keys(manifest.fingerprints).length} 个包`,
    ...(manifest.archiveFailed?.length > 0
      ? ['', '   ⚠ 存档失败（回退时这些包取不回旧版本）：', ...manifest.archiveFailed.map((row) => `     - ${row.name} —— ${row.reason}`)]
      : []),
    ...(manifest.health ? ['', `   已含 fiber 健康记录（${manifest.health.fibers?.length ?? 0} 项）`] : ['', '   未含 fiber 健康记录（宿主未采集；verify 第 4 项会 SKIP）']),
    '',
    `   回退命令：${manifest.rollbackHint}`,
  ]
  return lines.join('\n')
}

function printPlan(plan) {
  if (plan.ok !== true) return `❌ ${plan.error}`
  const lines = [
    `📋 差异计划（只读）— 目标还原点 ${plan.to}${plan.label ? ` · 标签 ${plan.label}` : ''}`,
    `   快照时间 ${plan.snapshotAt}`,
    `   变化 ${plan.counts.changes} 项 · 将写入 ${plan.counts.writes} 项 · 需安装 ${plan.counts.installs} 项 · 阻断 ${plan.counts.blockers} 项`,
    '',
  ]
  if (plan.changes.length === 0) lines.push('   （无差异 —— 当前状态与该还原点一致）')
  for (const change of plan.changes) {
    const body = Object.entries(change)
      .filter(([key]) => key !== 'kind')
      .map(([key, value]) => `${key}=${Array.isArray(value) ? value.length : JSON.stringify(value)}`)
      .join(' ')
    lines.push(`   · [${change.kind}] ${body}`)
  }
  if (plan.actions.length > 0) {
    lines.push('', '   将执行的写入：')
    for (const action of plan.actions) lines.push(`     - ${action.label ?? action.op}`)
  }
  if (plan.installCommands.length > 0) {
    lines.push('', '   需要你（或包管理器）执行的安装命令：')
    for (const row of plan.installCommands) lines.push(`     $ ${row.command}`)
  }
  if (plan.blockers.length > 0) {
    lines.push('', '   ⚠ 阻断项：')
    for (const blocker of plan.blockers) lines.push(`     - ${blocker}`)
  }
  lines.push('', `   执行：node bin/dsh-protocol-rollback.mjs apply --to ${plan.to} --yes`)
  return lines.join('\n')
}

function printVerify(result) {
  if (result.ok !== true && result.items === undefined) return `❌ ${result.error}`
  const lines = [`🔍 六项全量等效比对 — 还原点 ${result.to}`, `   ${result.summary}`, '']
  for (const item of result.items) {
    const mark = item.status === 'PASS' ? '✅' : item.status === 'SKIP' ? '➖' : '❌'
    lines.push(`   ${mark} ${item.n}. ${item.title} — ${item.status}`)
    for (const detail of item.detail ?? []) lines.push(`        ${detail}`)
  }
  return lines.join('\n')
}

function printList(rows) {
  if (rows.length === 0) return '（暂无还原点 —— 用 snapshot 建立一份）'
  const lines = [`共 ${rows.length} 份还原点（新→旧）：`]
  for (const row of rows) {
    lines.push(`  ${row.id}`)
    lines.push(`      ${row.at}${row.label ? ` · 标签 ${row.label}` : ''} · 本体 ${row.dshVersion ?? '未知'} · 插件 ${row.packages} 个 · 存档 ${row.archived} 个${row.hasHealth ? ' · 含 fiber 健康' : ''}`)
  }
  return lines.join('\n')
}

function main(argv) {
  const args = parseArgs(argv)
  const command = args._[0]
  const options = optionsFrom(args)
  const paths = resolvePaths(options)
  const asJson = args.json === true

  if (command === undefined || command === 'help' || args.help === true) {
    console.log(USAGE)
    return 0
  }

  if (command === 'snapshot') {
    const manifest = snapshot({
      ...options,
      label: typeof args.label === 'string' ? args.label : undefined,
      keep: args.keep !== undefined ? Number(args.keep) : undefined,
      dshVersion: detectDshVersion(paths.dshHome),
      protocolLayerVersion: readProtocolLayerVersion(paths.layerDir),
    })
    console.log(asJson ? JSON.stringify(manifest, null, 2) : printSnapshot(manifest))
    return 0
  }

  if (command === 'list') {
    // 读取顺序：新仓库 → 旧仓库（迁移前的还原点照样列得出来）
    const rows = listSnapshots(paths.snapshotReadDirs)
    if (asJson) {
      // JSON 输出保持「还原点数组」的既有形状，不改消费方契约
      console.log(JSON.stringify(rows, null, 2))
      return 0
    }
    console.log(`profile ${paths.profile} · 数据根 ${paths.dataDir}`)
    console.log(`仓库读取顺序 ${paths.snapshotReadDirs.join(' → ')}`)
    console.log(printList(rows))
    return 0
  }

  if (command === 'plan') {
    const plan = planRollback({ ...options, to: args.to })
    console.log(asJson ? JSON.stringify(plan, null, 2) : printPlan(plan))
    return plan.ok ? 0 : 2
  }

  if (command === 'apply') {
    if (args.yes !== true) {
      const plan = planRollback({ ...options, to: args.to })
      console.log(asJson ? JSON.stringify({ requiresYes: true, plan }, null, 2) : printPlan(plan))
      console.log('\n⚠ apply 需要显式确认：请复核上面的计划后加 --yes 重跑。')
      return 2
    }
    const result = applyRollback({ ...options, to: args.to, yes: true, install: args.install === true })
    if (asJson) {
      console.log(JSON.stringify(result, null, 2))
      return result.ok ? 0 : 3
    }
    if (result.ok !== true && result.applied === undefined) {
      console.log(`❌ ${result.error}`)
      return 3
    }
    const lines = [
      `${result.ok ? '✅' : '⚠'} 回退完成 — 目标还原点 ${result.to}`,
      `   写入成功 ${result.applied.length} 项 · 失败 ${result.failed.length} 项`,
      `   写前备份 ${result.backupsDir}`,
      `   审计日志 ${result.logFile ?? '(未落盘)'}`,
    ]
    for (const row of result.applied) lines.push(`     ✓ ${row.label ?? row.op}`)
    for (const row of result.failed) lines.push(`     ✗ ${row.label ?? row.op} —— ${row.error}`)
    if (result.installPending.length > 0) {
      lines.push('', '   ⚠ 以下包需要重新安装（本工具不代跑包管理器）：')
      for (const row of result.installPending) lines.push(`     $ ${row.command}`)
    }
    if (result.blockers.length > 0) {
      lines.push('', '   ⚠ 阻断项：')
      for (const blocker of result.blockers) lines.push(`     - ${blocker}`)
    }
    lines.push('', '   回退后建议：dsh-protocol-rollback verify --to ' + result.to)
    console.log(lines.join('\n'))
    return result.ok ? 0 : 3
  }

  if (command === 'verify') {
    const result = verifyEquivalent({ ...options, to: args.to })
    console.log(asJson ? JSON.stringify(result, null, 2) : printVerify(result))
    return result.ok ? 0 : 4
  }

  if (command === 'doctor') {
    const result = doctor(options)
    if (asJson) {
      console.log(JSON.stringify(result, null, 2))
      return 0
    }
    console.log(`🩺 ${result.verdict}`)
    for (const line of result.lines) console.log(`   ${line}`)
    return 0
  }

  console.log(`未知子命令「${command}」\n\n${USAGE}`)
  return 1
}

function readProtocolLayerVersion(layerDir) {
  try {
    const raw = JSON.parse(readFileSync(join(layerDir, 'package.json'), 'utf8'))
    return typeof raw?.version === 'string' ? raw.version : null
  } catch {
    return null
  }
}

// 只有被直接执行时才跑 main（被 import 时只导出 parseArgs，便于测试）
const invokedDirectly = process.argv[1] !== undefined && /dsh-protocol-rollback\.mjs$/.test(process.argv[1].replace(/\\/g, '/'))
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2))
}

export { main }
