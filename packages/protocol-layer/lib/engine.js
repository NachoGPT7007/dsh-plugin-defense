/**
 * dsh-protocol-layer —— 规则引擎（批次 1）
 *
 * 职责（方案 §5.B）：`能力探测 → 逐规则匹配 → bridge/yield → 自检 → 落盘证据`。
 *
 * 关键设计：
 *   · **不硬编码任何断裂面** —— 断裂面全部来自 `rules.js`；
 *   · **行为等价** —— 规则的 bridge 只调用 ProtocolLayer 上既有的实现方法，
 *     legacy 路径与规则路径跑的是同一份实现；
 *   · **失败隔离** —— 单条规则抛错只记入 results/errors，不影响其余规则，
 *     更不影响 DSH 启动；整体装配异常由 index.js 兜住并退回 legacy。
 *
 * @module dsh-protocol-layer/engine
 */

import { readdirSync } from 'node:fs'

import { RULES, summarizeRules } from './rules.js'

/** 探测的基本服务（存在性即能力）。 */
const SERVICE_PROBES = [
  'settings',
  'settingsScope',
  'webUiSettings',
  'slots',
  'locale',
  'connection',
  'remote',
  'webServer',
]

/** 探测的 settings 方法面（存在性 + 归属）。 */
const METHOD_PROBES = [
  'register',
  'installSection',
  'get',
  'set',
  'describe',
  'mutate',
  'update',
  'replace',
  'configure',
  'schema',
  'write',
  'invalidate',
  'revision',
  'namespaces',
]

export class CompatEngine {
  constructor(layer, options = {}) {
    this.layer = layer
    this.options = options
    this.mode = 'rules'
    this.degraded = false
    this.degradeReason = null
    /** 逐规则的执行结果（诊断证据） */
    this.results = []
    this.errors = []
    this.caps = null
    this.previous = null
    this.unknowns = null
    this.since = new Date().toISOString()
  }

  /** 跑一轮完整装配。抛错由调用方兜（整体退回 legacy）。 */
  start() {
    const layer = this.layer
    this.previous = layer.readCapabilitiesFile()
    this.caps = layer.probeCapabilities()
    layer.writeCapabilities(this.caps)

    this.results = []
    for (const rule of RULES) {
      // 非本层职责的规则（客户端半边 / 补丁层）只登记，不执行
      if (rule.owner !== 'protocol-layer') {
        this.results.push({ id: rule.id, protocol: rule.protocol, action: 'delegated', owner: rule.owner })
        continue
      }
      try {
        if (!rule.probe(this.caps)) {
          this.results.push({ id: rule.id, protocol: rule.protocol, action: 'skip', reason: 'not-broken' })
          continue
        }
        if (rule.yieldWhen && rule.yieldWhen(layer, this.caps)) {
          this.results.push({ id: rule.id, protocol: rule.protocol, action: 'yield', reason: '本体已自带' })
          continue
        }
        const out = rule.bridge ? rule.bridge(layer, this.caps) : undefined
        if (out && out.implemented === false) {
          this.results.push({ id: rule.id, protocol: rule.protocol, action: 'pending', pending: rule.pending ?? null })
          continue
        }
        const ok = rule.verify ? rule.verify(layer, this.caps, out) : true
        this.results.push({
          id: rule.id,
          protocol: rule.protocol,
          action: ok ? 'bridged' : 'bridge-unverified',
          evidence: rule.evidence ?? [],
        })
      } catch (err) {
        const message = errorText(err)
        this.errors.push({ id: rule.id, error: message })
        this.results.push({ id: rule.id, protocol: rule.protocol, action: 'error', error: message })
      }
    }

    // 与 legacy 路径一致的收尾
    try {
      layer.refreshOfficial({ notify: false })
    } catch (err) {
      layer.lastOfficialError = errorText(err)
    }

    this.unknowns = layer.computeUnknowns(this.caps, this.previous)
    layer.writeUnknowns(this.unknowns)

    return this.summary()
  }

  /** 引擎状态快照（进 status.json）。 */
  summary() {
    return {
      mode: this.mode,
      degraded: this.degraded,
      degradeReason: this.degradeReason,
      since: this.since,
      at: new Date().toISOString(),
      rules: summarizeRules(this.results),
      results: this.results,
      errors: this.errors,
      unknowns: this.unknowns ? this.unknowns.unknowns.length : null,
    }
  }
}

/**
 * 能力探测（方案 §5.A）。
 *
 * 判定依据是**能力有无**，不是版本号 —— 这是「不绑版本」的实现基础。
 * 必须在方法面桥接**之前**执行，否则探到的「本体自带/协议层装的」会失真。
 */
export function probeCapabilities(ctx, getSettings) {
  const services = {}
  for (const name of SERVICE_PROBES) {
    services[name] = servicePresent(ctx, name)
  }

  const settingsMethods = {}
  const settings = safeCall(getSettings)
  for (const method of METHOD_PROBES) {
    let value
    try {
      value = settings ? settings[method] : undefined
    } catch {
      value = undefined
    }
    const present = typeof value === 'function'
    const own = present && settings ? Object.prototype.hasOwnProperty.call(settings, method) : false
    settingsMethods[method] = {
      present,
      owner: present ? (own ? 'instance' : 'prototype') : null,
      /** origin 语义：本体自带 = 原型方法（真实实现）；协议层装的 = 实例自有属性（垫片） */
      origin: present ? (own ? '协议层垫片' : '本体自带') : null,
    }
  }

  const slots = probeSlots(services.slots ? safeGet(ctx, 'slots') : undefined)

  return {
    at: new Date().toISOString(),
    dshVersion: detectDshVersion(),
    node: typeof process !== 'undefined' ? process.version : null,
    services,
    settingsMethods,
    slots,
    /** 客户端契约面（2026-09-23 新增 · 交接书 §5 V15/V16）：宿主侧可得，无需浏览器认证 */
    clientContract: probeClientContract(ctx),
  }
}

/**
 * 探测客户端契约面（2026-09-23 新增 · 交接书 §5 V15/V16）。
 *
 * 背景：`dsh.client.inject` 是插件对**客户端模块**的声明式依赖，客户端 cordis 走
 * inject waiting 语义（等依赖就绪才 apply）。声明了一个无人提供的模块 id，该插件的
 * 客户端半边就一直等待 → 永不 apply → **UI 静默消失**（不报错，宿主 fiber 仍全绿）。
 *
 * 数据源（全部宿主侧可得，无需浏览器认证 —— 这是绕过 `dsh web authentication required` 的只读通道）：
 *   · `clientModules.table`：Map<包名, { entry:{id,url,rev,inject},
 *     meta:{clientPath,inject,external,immediately}, … }>
 *   · `clientModules.composed.entries`：实际进入客户端 boot graph 的执行序（权威执行集）
 *
 * 判据：**声明了却不在提供集里**的 inject 名。这与「上一份能力快照」无关，属绝对断裂，
 * 由 index.js 的 computeUnknowns 记为 kind='client-module-missing'。
 */
export function probeClientContract(ctx) {
  const out = {
    available: false,
    source: null,
    providedCount: 0,
    consumerCount: 0,
    consumers: [],
    missing: [],
    note: null,
  }
  let cm
  try {
    cm = ctx && typeof ctx.get === 'function' ? ctx.get('clientModules') : ctx && ctx.clientModules
  } catch {
    cm = undefined
  }
  if (!cm || !cm.table || typeof cm.table.keys !== 'function') {
    out.note = 'clientModules 服务不可用（非 web 载体 / 未装配 / 非宿主场景）'
    return out
  }
  out.available = true

  const provided = new Set()
  let usedGraph = false
  try {
    for (const id of cm.table.keys()) provided.add(id)
  } catch {
    /* 表遍历失败不影响后续判定 */
  }
  try {
    const graph = cm.composed
    if (graph && Array.isArray(graph.entries)) {
      for (const row of graph.entries) if (row && row.id) provided.add(row.id)
      usedGraph = true
    }
  } catch {
    /* composed 不可读时退回 table 口径 */
  }
  out.source = usedGraph ? 'clientModules.table + composed.entries' : 'clientModules.table'

  // ── 提供面补充（2026-09-23 修正，消除误报）────────────────────────────────
  // 静态表模块（`dsh-client-ui-slots`、`dsh-client-ui-primitives` 等）是**内联进
  // shell** 的：它们既不在 `composed.entries`（不加 graph 边），也不在 `table` 里，
  // 但从 bundle 的绝对路径可以反推本体包树，包树里存在同名目录即视为「本体提供」。
  // 不做这一步会把 slots / primitives 误报成「声明了却无人提供」（首版实测误报 2 条）。
  try {
    const roots = new Set()
    for (const rec of cm.table.values()) {
      const p = rec && rec.baseline && rec.baseline.path
      if (typeof p !== 'string') continue
      const m = /^(.*[\\/]node_modules[\\/]@deepseek-ai)[\\/]/.exec(p)
      if (m) roots.add(m[1])
    }
    out.pkgRoots = Array.from(roots)
    for (const root of roots) {
      let names = []
      try {
        names = readdirSync(root)
      } catch {
        continue
      }
      for (const n of names) {
        if (typeof n === 'string' && n !== '' && !n.startsWith('.')) provided.add('@deepseek-ai/' + n)
      }
    }
  } catch (err) {
    out.note = `本体包树探测失败（提供面可能不完整）：${errorText(err)}`
  }

  out.providedCount = provided.size

  const missingMap = new Map()
  try {
    for (const [pkgId, rec] of cm.table) {
      const meta = (rec && rec.meta) || {}
      const entry = (rec && rec.entry) || {}
      const inject = Array.isArray(meta.inject)
        ? meta.inject
        : Array.isArray(entry.inject)
          ? entry.inject
          : []
      if (inject.length === 0) continue
      const miss = inject.filter((name) => typeof name === 'string' && !provided.has(name))
      out.consumers.push({ package: pkgId, inject, missing: miss })
      for (const name of miss) {
        if (!missingMap.has(name)) missingMap.set(name, [])
        missingMap.get(name).push(pkgId)
      }
    }
  } catch (err) {
    out.note = `遍历客户端模块表失败：${errorText(err)}`
  }
  out.consumerCount = out.consumers.length
  out.missing = Array.from(missingMap.entries()).map(([name, packages]) => ({ name, packages }))
  return out
}

/** 探测 slots 服务的关键形态（P8 判定依据）。 */
function probeSlots(slots) {
  if (!slots || typeof slots !== 'object') return { present: false, kind: null, requiresId: null, hasRegister: false }
  const info = { present: true, kind: null, requiresId: null, hasRegister: typeof slots.register === 'function' }
  try {
    const entries = typeof slots.entries === 'function' ? slots.entries('conversation.chat.turnTail') : undefined
    if (Array.isArray(entries) && entries.length > 0) {
      const row = entries[0] ?? {}
      info.kind = typeof row.kind === 'string' ? row.kind : null
      info.requiresId = row.requiresId === undefined ? row.options?.id !== undefined ? true : null : Boolean(row.requiresId)
    }
  } catch {
    /* 形态探测失败不影响主流程 */
  }
  return info
}

function servicePresent(ctx, name) {
  const direct = safeGet(ctx, name)
  if (direct !== undefined && direct !== null) return true
  try {
    const viaGet = ctx?.get?.(name, false)
    return viaGet !== undefined && viaGet !== null
  } catch {
    return false
  }
}

function safeGet(ctx, name) {
  try {
    return ctx?.[name]
  } catch {
    return undefined
  }
}

function safeCall(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

/** 尽力探测本体版本号（仅作证据字段，不参与任何判定）。 */
function detectDshVersion() {
  try {
    return process.env.DSH_VERSION ?? null
  } catch {
    return null
  }
}

export function errorText(err) {
  if (err === undefined || err === null) return 'unknown'
  if (typeof err === 'string') return err
  if (err instanceof Error) return err.message
  try {
    return String(err)
  } catch {
    return 'unprintable'
  }
}
