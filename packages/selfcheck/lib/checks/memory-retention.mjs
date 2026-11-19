/**
 * 检查项：记忆留存分层（大类：记忆类）
 *
 * 只读：读 memory-recall-ledger.jsonl + 卡片 frontmatter 的 statue 字段，
 * 算 hot / warm / cold / dead 四层，报告分层比例与「标记漂移」。
 * 不参与检索、不改卡、不移动文件——分层只用于把「值得记住」与「值得遗忘」分开。
 *
 * 分层口径（与 scripts/memory-retention-mark.mjs 同源）：
 *   value = 命中权重和 × exp(-距上次命中天数/60) × 类型系数
 *   hot   = 近 30 天有命中且 value ≥ 0.3
 *   warm  = 近 90 天有命中
 *   cold  = 零命中但 90 天内改过
 *   dead  = 零命中且超 90 天未改
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { homedir } from 'node:os'

export const id = 'memory-retention'
export const label = '记忆类'
export const description = '记忆留存分层（hot/warm/cold/dead）与 lifecycle 标记漂移'

const KIND_W = { '08-Mistakes': 1.2, '03-Knowledge': 1.0, '02-Projects': 1.0, '07-Tools': 0.9, '05-Prompts': 0.8, '01-Profile': 0.8, '04-Content': 0.7, '00-System': 0.3, turns: 0.5 }

function vaultRoot(context) {
  return (typeof context?.memoryVault === 'string' && context.memoryVault) ||
    join(homedir(), '.dsh-web-lab', 'memory-vault')
}

function readLedger(vault) {
  const p = join(vault, '..', 'memory-recall-ledger.jsonl')
  if (!existsSync(p)) return []
  try {
    return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l) } catch { return null }
    }).filter(Boolean)
  } catch { return [] }
}

export function detect(context) {
  const findings = []
  try {
    const vault = vaultRoot(context)
    if (!existsSync(vault)) return findings
    const rows = readLedger(vault)
    const hit = new Map() // rel -> {count, wsum, last}
    for (const r of rows) {
      for (const h of r.hits || []) {
        const c = hit.get(h.path) || { count: 0, wsum: 0, last: '' }
        c.count += 1; c.wsum += Number(h.score) || 0
        if (!c.last || r.ts > c.last) c.last = r.ts
        hit.set(h.path, c)
      }
    }
    const now = Date.now()
    const layers = { hot: 0, warm: 0, cold: 0, dead: 0 }
    let unmarked = 0, drifted = 0
    const deadSamples = []
    const walk = (dir, area) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name)
        if (e.isDirectory()) { if (!['.index', '.git'].includes(e.name)) walk(p, area || e.name); continue }
        if (!e.name.endsWith('.md')) continue
        const rel = relative(vault, p)
        // 不能只读前 800 字节：atoms 多的卡 frontmatter 可到 4KB，statue 会落在后面
        const full = (() => { try { return readFileSync(p, 'utf8') } catch { return '' } })()
        if (!full) continue // 0 字节空文件不计入分层
        if (/^status:\s*deleted/m.test(full)) continue // 已删卡不参与分层
        const fm = (/^---\r?\n([\s\S]*?)\r?\n---/.exec(full) || [])[1] ?? ''
        const marked = (fm.match(/^lifecycle:\s*(\w+)/m) || [])[1]
        const h = hit.get(rel)
        const daysHit = h ? (now - Date.parse(h.last)) / 864e5 : Infinity
        let daysMtime = Infinity
        try { daysMtime = (now - statSync(p).mtimeMs) / 864e5 } catch {}
        const value = h ? h.wsum * Math.exp(-daysHit / 60) * (KIND_W[area || rel.split('/')[0]] ?? 0.7) : 0
        let layer
        if (h && daysHit <= 30 && value >= 0.3) layer = 'hot'
        else if (h && daysHit <= 90) layer = 'warm'
        else if (daysMtime <= 90) layer = 'cold'
        else layer = 'dead'
        layers[layer]++
        if (!marked) unmarked++
        else if (marked !== layer) drifted++
        if (layer === 'dead' && deadSamples.length < 8) deadSamples.push(rel)
      }
    }
    walk(vault, '')
    const total = layers.hot + layers.warm + layers.cold + layers.dead
    if (!total) return findings
    findings.push({
      level: 'info', check: id, code: 'memory-retention/summary', target: vault,
      message: `留存分层 ${total} 张：hot ${layers.hot} / warm ${layers.warm} / cold ${layers.cold} / dead ${layers.dead}`,
      hint: '分层只读，不参与检索；跑 scripts/memory-retention-mark.mjs --apply 可把 lifecycle 标记同步到卡上',
    })
    if (rows.length < 30) {
      findings.push({
        level: 'info', check: id, code: 'memory-retention/insufficient-ledger',
        message: `召回账本只有 ${rows.length} 次检索，cold/dead 判定暂不可信`,
        hint: '等账本累积到 30 次以上再看分层比例',
      })
    }
    if (unmarked) {
      findings.push({
        level: 'warn', check: id, code: 'memory-retention/unmarked',
        // deferrable：这是「该补标记了」的家务状态，不是故障。若让它参与 isAbnormal，
        // 自检会因为一条长期存在的清点结论永久 armed、永不退场（2026-11-19 实测：
        // 52 次启动 0 次退场）。标记它可延迟，退场判据跳过，但报告里照常显示。
        deferrable: true,
        message: `${unmarked} 张卡没有 lifecycle 标记（共 ${total}）`,
        hint: 'node ~/dsh-armory/scripts/memory-retention-mark.mjs --apply',
      })
    }
    if (drifted) {
      findings.push({
        level: 'warn', check: id, code: 'memory-retention/drift',
        deferrable: true,
        message: `${drifted} 张卡的 statue 与最新分层不一致`,
        hint: '重跑标记脚本即可（只改 statue 一行，不动正文）',
      })
    }
    if (layers.dead) {
      findings.push({
        level: 'info', check: id, code: 'memory-retention/dead',
        message: `dead 候选 ${layers.dead} 张（零命中且超 90 天未改）`,
        hint: deadSamples.join('、'),
      })
    }
  } catch (e) {
    findings.push({ level: 'warn', check: id, code: 'memory-retention/failed', message: `留存分层检查失败：${String(e?.message || e).slice(0, 120)}` })
  }
  return findings
}
