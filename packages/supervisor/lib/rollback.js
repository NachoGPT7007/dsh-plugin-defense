/**
 * dsh-local-supervisor —— `local_rollback` 工具实现（批次 3）
 *
 * 定位：**DSH 内的回退入口**（DSH 起不来时用带外 CLI）。
 * 与协议层共用同一份还原点内核（`dsh-protocol-layer/lib/rollback.js`），
 * 避免出现「两套回退语义」这种最危险的漂移。
 *
 * 优先级：
 *   ① 若协议层已装配（能拿到它的活实例）→ 用实例方法，verify 第 4 项可带上
 *      宿主实时采集的 fiber 健康（不再 SKIP）；
 *   ② 否则退回直接读还原点内核（离线可用的 list / plan / verify / doctor）。
 *
 * 安全边界：本工具只做「记录 / 只读差异 / 六项比对 / 转交回退执行」；
 * 真正的写入由协议层内核完成，带写前备份 + 原子写 + 装配声明字段白名单。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const readManifest = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** 从清单 entries 定位协议层包目录（清单是人工维护的装配真源，不猜路径）。 */
const layerDirOf = (report) => {
  const manifest = readManifest(report?.manifestPath)
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : []
  const entry = entries.find((item) => item?.name === 'dsh-protocol-layer')
  const dir = typeof entry?.path === 'string' ? entry.path : typeof entry?.legacyPath === 'string' ? entry.legacyPath : ''
  return dir === '' ? null : dir
}

/** 载入协议层：优先活实例，其次离线内核。 */
async function loadProtocolLayer(report) {
  const dir = layerDirOf(report)
  if (dir === null) return { ok: false, error: 'ERROR: 清单 entries 里找不到 dsh-protocol-layer 的源路径' }
  if (!existsSync(join(dir, 'lib', 'rollback.js'))) return { ok: false, error: `ERROR: 协议层缺少 lib/rollback.js（${dir}）` }

  let layer = null
  try {
    const mod = await import(pathToFileURL(join(dir, 'lib', 'index.js')).href)
    if (typeof mod.instance === 'function') layer = mod.instance()
  } catch {
    layer = null
  }
  const core = await import(pathToFileURL(join(dir, 'lib', 'rollback.js')).href)
  return { ok: true, dir, layer, core }
}

const line = (title, rows) => [`${title}`, ...rows.map((row) => `  ${row}`)].join('\n')

/**
 * 工具入口（与其它 local_* 工具同签名）。
 * @param {object|null} report 最近一轮巡检报告
 * @param {{action?:string, to?:string, label?:string, confirm?:boolean}} args
 */
export const rollback = async (report, args, ctx, api) => {
  const action = String(args?.action ?? 'doctor').trim()
  const to = typeof args?.to === 'string' ? args.to : undefined
  const loaded = await loadProtocolLayer(report)
  if (loaded.ok !== true) return loaded.error
  const { layer, core, dir } = loaded
  const source = layer === null ? '离线内核（协议层未装配）' : '协议层活实例'

  try {
    if (action === 'snapshot') {
      if (layer === null) {
        const manifest = core.snapshot({ label: typeof args?.label === 'string' ? args.label : undefined })
        return line(`✅ 还原点已建立（${source}）：${manifest.id}`, [
          `插件 ${manifest.packages.length} 个 · 存档 ${manifest.archivedPackages.length} 个 · 指纹 ${Object.keys(manifest.fingerprints).length} 个包`,
          `第 4 项 fiber 健康：离线建立，未采集（verify 时会 SKIP）`,
          `回退命令：${manifest.rollbackHint}`,
        ])
      }
      const manifest = layer.takeSnapshot({ label: typeof args?.label === 'string' ? args.label : undefined })
      if (manifest === null) return 'ERROR: 建立还原点失败（详见 DSH 日志）'
      return line(`✅ 还原点已建立（${source}）：${manifest.id}`, [
        `插件 ${manifest.packages.length} 个 · 存档 ${manifest.archivedPackages.length} 个 · 指纹 ${Object.keys(manifest.fingerprints).length} 个包`,
        `第 4 项 fiber 健康：已采集 ${manifest.health?.total ?? 0} 项（failed ${manifest.health?.failed ?? 0}）`,
        `回退命令：${manifest.rollbackHint}`,
      ])
    }

    if (action === 'list') {
      const rows = core.listSnapshots(layer === null ? core.resolvePaths({}).snapshotsDir : layer.rollbackPaths.snapshotsDir)
      if (rows.length === 0) return '（暂无还原点 —— 先执行 action=snapshot）'
      return line(`还原点 ${rows.length} 份（新→旧）：`, rows.map((row) => `${row.id} · ${row.at}${row.label ? ` · 标签 ${row.label}` : ''} · 插件 ${row.packages}${row.hasHealth ? ' · 含 fiber' : ''}`))
    }

    if (action === 'plan') {
      if (to === undefined) return 'ERROR: plan 需要 to=<还原点 id>（先用 action=list 查看）'
      const plan = layer === null ? core.planRollback({ to }) : layer.rollbackPlan(to)
      if (plan.ok !== true) return `❌ ${plan.error}`
      const rows = [
        `目标 ${plan.to}${plan.label ? ` · 标签 ${plan.label}` : ''} · 快照时间 ${plan.snapshotAt}`,
        `变化 ${plan.counts.changes} 项 · 将写入 ${plan.counts.writes} 项 · 需安装 ${plan.counts.installs} 项 · 阻断 ${plan.counts.blockers} 项`,
      ]
      for (const change of plan.changes) rows.push(`· [${change.kind}] ${Object.entries(change).filter(([k]) => k !== 'kind').map(([k, v]) => `${k}=${Array.isArray(v) ? v.length : JSON.stringify(v)}`).join(' ')}`)
      for (const act of plan.actions) rows.push(`⇒ 将执行：${act.label ?? act.op}`)
      for (const row of plan.installCommands) rows.push(`$ ${row.command}`)
      for (const blocker of plan.blockers) rows.push(`⚠ ${blocker}`)
      rows.push(`执行：action=apply, to=${plan.to}, confirm=true`)
      return line('📋 差异计划（只读）', rows)
    }

    if (action === 'apply') {
      if (to === undefined) return 'ERROR: apply 需要 to=<还原点 id>'
      if (args?.confirm !== true) {
        const plan = layer === null ? core.planRollback({ to }) : layer.rollbackPlan(to)
        const summary = plan.ok === true ? `变化 ${plan.counts.changes} 项 · 将写入 ${plan.counts.writes} 项 · 阻断 ${plan.counts.blockers} 项` : plan.error
        return `⚠ apply 需要显式确认（confirm: true）。当前计划：${summary}\n先用 action=plan 复核差异，再加 confirm: true 重跑。`
      }
      const result = layer === null ? core.applyRollback({ to, yes: true }) : layer.rollbackApply(to, { yes: true })
      if (result.ok !== true && result.applied === undefined) return `❌ ${result.error}`
      const rows = [
        `写入成功 ${result.applied.length} 项 · 失败 ${result.failed.length} 项`,
        `写前备份 ${result.backupsDir}`,
        `审计日志 ${result.logFile ?? '(未落盘)'}`,
      ]
      for (const row of result.applied) rows.push(`✓ ${row.label ?? row.op}`)
      for (const row of result.failed) rows.push(`✗ ${row.label ?? row.op} —— ${row.error}`)
      for (const row of result.installPending ?? []) rows.push(`$ ${row.command}`)
      for (const blocker of result.blockers ?? []) rows.push(`⚠ ${blocker}`)
      rows.push(`回退后建议：action=verify, to=${to}`)
      try {
        api?.refresh?.()
      } catch {
        /* 刷新失败不影响回退结果 */
      }
      return line(`${result.ok ? '✅' : '⚠'} 回退完成 —— ${to}`, rows)
    }

    if (action === 'verify') {
      if (to === undefined) return 'ERROR: verify 需要 to=<还原点 id>'
      const result = layer === null ? core.verifyEquivalent({ to }) : layer.rollbackVerify(to)
      if (result.items === undefined) return `❌ ${result.error}`
      const rows = [result.summary]
      for (const item of result.items) {
        rows.push(`${item.status === 'PASS' ? '✅' : item.status === 'SKIP' ? '➖' : '❌'} ${item.n}. ${item.title} — ${item.status}`)
        for (const detail of item.detail ?? []) rows.push(`     ${detail}`)
      }
      return line(`🔍 六项全量等效比对 — ${result.to}（${source}）`, rows)
    }

    if (action === 'doctor') {
      const result = core.doctor(layer === null ? {} : layer.rollbackPaths)
      return line(`🩺 ${result.verdict}`, result.lines ?? [])
    }

    return `ERROR: 未知 action "${action}"（支持 snapshot / list / plan / apply / verify / doctor）`
  } catch (error) {
    return `ERROR: local_rollback 执行失败 —— ${error?.message ?? String(error)}`
  }
}

/** 供诊断使用：协议层包目录解析结果。 */
// layerDir 导出已移除（2026-11-19）：全仓库无 import 者，layerDirOf 仍在本文件内使用。
