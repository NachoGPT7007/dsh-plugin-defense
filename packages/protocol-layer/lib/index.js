/**
 * dsh-protocol-layer —— DSH 统一协议层（宿主侧实现）
 *
 * 定位：覆盖在「插件层」之上、「监督层」之下。
 *
 * 职责（只做协议转换，不做功能性补丁、不修改任何文件）：
 *   把 DSH 本体演进中**改签或移除**的对外服务协议，在运行时重新提供为兼容面，
 *   使第三方插件不必改动任何文件即可与新版本体共存。
 *
 * 本版覆盖面（对应普查口径 P1–P7 的宿主侧部分）：
 *   P1 settingsScope 服务重建 —— bind({ namespace }) → scope{ getSnapshot(), subscribe() }
 *   P2 settings.register(ns, schema, options) → scope{ get(), watch() }
 *   P3 settings.installSection(ctx, ns, schema, value, options)
 *   P4 settings.get(ns)
 *   P5 settings.set(ns, value)
 *   P7 webUiSettings —— 不主动提供；消费方 `(ctx.get("webUiSettings") ?? ctx.settingsScope)`
 *      在 settingsScope 存在后自行回退成功，因此由 P1 自愈。
 *
 * 明确不做（超出「协议转换」边界）：
 *   P8 客户端 bundle 内的 slot kind 迁移 —— 发生在浏览器侧，宿主侧够不到
 *   P9 已从本体移除的包引用 —— 属构建期依赖修复，归 dsh-optimized-package
 *
 * 设计约束（沿用本仓库本地包惯例）：
 *   · 零运行时依赖、无构建步骤，只 import node: 内置模块；
 *   · 幂等 —— 本体若把某个协议加回来，协议层检测到后自动让位、不再覆盖；
 *   · 失败隔离 —— 任何桥接异常都只记日志，绝不影响 DSH 启动。
 *
 * @module dsh-protocol-layer
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, basename } from 'node:path'
import { CompatEngine, probeCapabilities as probeCapabilitiesImpl } from './engine.js'
import {
  applyRollback,
  doctor as rollbackDoctor,
  listSnapshots,
  planRollback,
  resolvePaths as resolveRollbackPaths,
  resolveReadFile,
  snapshot as takeSnapshotImpl,
  verifyEquivalent,
} from './rollback.js'

export const name = 'dsh-protocol-layer'

/**
 * 等 settings 服务就绪后再装配：方法面桥接必须在拿到真实的 settings 实例之后进行，
 * 否则会桥接到一个尚不存在的对象上。
 */
export const inject = ['settings']

export const PROTOCOL_LAYER_VERSION = '0.1.0'

/**
 * 桥接方法的标记位。
 *
 * 用途：区分「协议层装上的垫片」与「本体自带的真实实现」。
 * 热重载时上一代协议层的垫片仍留在 settings 单例上，若无此标记就会被误判成
 * 「本体已提供」而让位 —— 结果是调用走上一代的闭包，新实例观测不到任何活动。
 */
export const BRIDGE_MARK = Symbol.for('dsh-protocol-layer.bridge')

/**
 * 「被包装前的原始实现」标记。
 *
 * P6 的 4 个方法（describe / mutate / update / replace）不是补充而是**包装**：
 * 本体已经提供了它们，协议层要在它们的结果之上叠加兼容命名空间。标记保留原始函数，
 * 既避免包装层递归调用自己，也让热重载后的新一代能剥掉上一代包装、重新接管。
 */
export const ORIGINAL_MARK = Symbol.for('dsh-protocol-layer.original')

/**
 * P6：需要包装（而非补充）的官方方法。
 *
 * describe —— 官方视图只收录「有 volatile 字段的 loader entry」，协议层代管的
 *   第三方命名空间必须追加进去，否则设置客户端拿到空 namespaces 直接进错误边界。
 * mutate / update / replace —— 官方写路径要求 ns 是「有 volatile 字段的 loader entry」，
 *   对协议层代管的 ns 会抛 `No configurable plugin entry` / `has no volatile fields`，
 *   所以必须分流到兼容存储。
 */
export const WRAPPED_METHODS = ['describe', 'mutate', 'update', 'replace']

/** 缺省配置（可由 bundle patch 的 config 覆盖）。 */
export const DEFAULT_OPTIONS = {
  /**
   * 装配路径（批次 1 新增）：
   *   'rules'  = 规则表引擎（默认）—— 能力探测 → 逐规则 bridge/yield → 自检 → 落盘证据
   *   'legacy' = 迁移前的硬编码实现（保留为退路，两者跑同一份实现方法，行为等价）
   * 规则路径装配异常时会自动退回 legacy 并记录告警。
   */
  engine: 'rules',
  /**
   * 数据根（批次 4 新增的**显式覆盖入口**）：缺省按 profile 隔离到
   * `<DSH_HOME>/protocol-layer/profiles/<profile>`；置为绝对路径即整体接管
   * （此时 storeFile / statusFile / … 的缺省值都跟着走这个根）。
   */
  dataDir: null,
  /** 兼容存储文件；缺省 <DSH_HOME>/protocol-layer/profiles/<profile>/store.json（新路径缺席时回落读旧根同名单文件） */
  storeFile: null,
  /** 运行状态文件；缺省 <DSH_HOME>/protocol-layer/profiles/<profile>/status.json */
  statusFile: null,
  /** 注册关系持久化（热重载回放用）；缺省 <DSH_HOME>/protocol-layer/profiles/<profile>/registry.json（回落读旧根同名文件） */
  registryFile: null,
  /** 能力探测结果；缺省 <DSH_HOME>/protocol-layer/profiles/<profile>/capabilities.json（回落读旧根同名文件） */
  capabilitiesFile: null,
  /** 未覆盖断裂面；缺省 <DSH_HOME>/protocol-layer/profiles/<profile>/unknowns.json */
  unknownsFile: null,
  /** 轮询官方 settings.describe() 的间隔（毫秒）；0 表示不轮询 */
  pollIntervalMs: 2000,
  /** 是否输出详细日志 */
  verbose: false,
  /**
   * 批次 3：启动后自动建一份**滚动还原点**（方案 §6.4-2）。
   * 之所以延迟 + 去重：快照要把市场装入的整包内容存档，启动期立刻做会与
   * 插件装配抢 IO；且同一份还原点在短时间内重复建立没有意义。
   */
  snapshotOnStart: true,
  /** 滚动快照保留份数（方案 §6.5） */
  snapshotKeep: 10,
  /** 启动快照的最短间隔（毫秒）；间隔内已有快照则跳过 */
  snapshotMinIntervalMs: 10 * 60 * 1000,
  /** 启动快照延迟（毫秒）：等插件装配完再采集 fiber 健康 */
  snapshotDelayMs: 60 * 1000,
  /**
   * 代管命名空间的 revision 口径统一（默认关闭，保持旧行为）。
   *
   * 背景：代管 ns 有过两条互相打架的写入路径 —— `write()` 成功时显式
   * `official.set()` 把它塞进官方缓存，而下一轮 `refreshOfficial()` 又把它删掉
   * （它不在官方 seen 集合里）。于是 `mergedValue()` 的取值来源在 official 与兼容
   * 存储之间反复切换，revision 随之跳动：设置页读到的 revision 与提交校验时算出的
   * revision 不是同一个数，表现为「保存永远被 settings 版本冲突拒绝」
   * （editBridged 的栅栏：stats.writes 增长而 storeWrites 恒为 0）。
   *
   * 开启后：代管 ns 一律以兼容存储为唯一来源，读写同源，栅栏不再误拒。
   */
  unifyBridgedRevision: false,
}

// ─────────────────────────────────────────────────────────────
// 小工具
// ─────────────────────────────────────────────────────────────

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const isFn = (v) => typeof v === 'function'

/** 安全深拷贝：失败时退回原值（协议层不因克隆失败而中断）。 */
function safeClone(value) {
  if (value === undefined || value === null) return value
  try {
    return structuredClone(value)
  } catch {
    return value
  }
}

/** 解析 DSH 主目录，与 DSH 本体保持同一口径。 */
function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv
  return join(homedir(), '.dsh')
}

/**
 * 从插件声明的 Config schema 提取「默认值对象」。
 *
 * 为什么需要它：旧契约 `settings.register(ns, schema)` 返回的 scope，其 `get()`
 * 是「已按 schema 填好默认值的对象」。调用点普遍直接读 `scope.get().<字段>`
 * （典型：`dsh-better-sidebar` 读 `.agentTerminalTools`），且**不传** `options.base`。
 * 若本层不补默认值，`snapshot()` 会落到 `source:'empty'`（value 为 undefined），
 * 消费方随即抛 `Cannot read properties of undefined (reading '<字段>')`、其 fiber 失败；
 * 失败后它再访问 `ctx.settings` 就会报
 * `cannot get required service "settings" in inactive context`。
 *
 * schemastery / zod 的 schema 都是可调用对象，`schema({})` 即得默认值填充结果；
 * 同时兼容 Standard Schema 的 `~standard.validate({})`。schema 含必填字段时两者
 * 都可能抛错 —— 此时返回 undefined，由 createScope 里的 `{}` 兜底接住。
 */
function defaultsFromSchema(schema) {
  if (!isFn(schema) && !isObject(schema)) return undefined
  try {
    if (isFn(schema)) {
      const v = schema({})
      if (isObject(v)) return safeClone(v)
    }
  } catch {
    /* 必填字段会让解析抛错 —— 交给下一个策略 */
  }
  try {
    const std = isObject(schema) ? schema['~standard'] : undefined
    if (isObject(std) && isFn(std.validate)) {
      const r = std.validate({})
      if (isObject(r) && r.issues === undefined && isObject(r.value)) return safeClone(r.value)
    }
  } catch {
    /* 同上 */
  }
  return undefined
}

/** 原子写入：同目录临时文件 + rename，避免读到半个文件。 */
function writeFileAtomic(file, text) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

// ─────────────────────────────────────────────────────────────
// 兼容存储：namespace → { value, revision }
// ─────────────────────────────────────────────────────────────

/**
 * 协议层自有的兼容命名空间存储。
 *
 * 为什么需要它：新版 settings 服务只对声明了 `.volatile()` 的字段开放表单读写，
 * 而第三方插件的 Config 没有 volatile 字段 —— 官方的 describe() 会跳过它们、
 * write() 会抛 `Plugin entry "X" has no volatile fields`。所以协议层必须自带
 * 一份「命名空间 → 值」的落地存储，才能让这些插件的设置真正可读可写。
 */
export class CompatStore {
  /**
   * @param {string} file  写入 + 优先读取的路径（profile 隔离后的新路径）
   * @param {{legacyFile?: string}} [options] 旧口径回落读文件（迁移兼容）：
   *   **仅当 `file` 不存在时**改读它；写入永远落 `file`，旧文件既不删也不搬。
   */
  constructor(file, options = {}) {
    this.file = file
    this.legacyFile = typeof options.legacyFile === 'string' && options.legacyFile !== '' ? options.legacyFile : null
    this.data = { version: 1, namespaces: {} }
    this.loaded = false
  }

  load() {
    if (this.loaded) return this.data
    this.loaded = true
    try {
      const source =
        existsSync(this.file) || this.legacyFile === null || !existsSync(this.legacyFile) ? this.file : this.legacyFile
      if (existsSync(source)) {
        const raw = JSON.parse(readFileSync(source, 'utf8'))
        if (isObject(raw) && isObject(raw.namespaces)) {
          this.data = { version: 1, namespaces: raw.namespaces }
        }
      }
    } catch {
      // 存储损坏不致命：以空存储继续，后续写入会重建文件
    }
    return this.data
  }

  entry(ns) {
    const found = this.load().namespaces[ns]
    return isObject(found) ? found : undefined
  }

  get(ns) {
    return this.entry(ns)?.value
  }

  set(ns, value) {
    const data = this.load()
    const prev = data.namespaces[ns]
    const revision = (isObject(prev) && Number.isFinite(prev.revision) ? prev.revision : 0) + 1
    const entry = { value: safeClone(value), revision, updatedAt: new Date().toISOString() }
    data.namespaces[ns] = entry
    this.flush()
    return entry
  }

  flush() {
    return writeFileAtomic(this.file, JSON.stringify(this.data, null, 2))
  }

  namespaces() {
    return Object.keys(this.load().namespaces)
  }
}

// ─────────────────────────────────────────────────────────────
// 注册关系持久化（批次 1 新增 · 补 D4「热重载有损」）
// ─────────────────────────────────────────────────────────────

/**
 * 注册关系存储：`ns → { via, defaults, descriptor, registeredAt, ownerHint }`。
 *
 * 为什么必须有它（方案 §3.3 D4）：协议层的 `ownedNamespaces` / `defaults` /
 * `schemas` 全是**实例内存态**，由各插件在 `apply()` 时**单向调用**
 * `settings.register` / `installSection` 填充。热重载协议层 = 换新实例，
 * 而其他插件早已运行、不会再调一次 —— 实测 `ownedNamespaces` 21 → 1，
 * 设置页里对应设置项集体消失。
 *
 * 解法：注册时落盘，启动时先回放，再对外服务。
 */
export class RegistryStore {
  /**
   * @param {string} file  写入 + 优先读取的路径（profile 隔离后的新路径）
   * @param {{legacyFile?: string}} [options] 旧口径回落读文件（迁移兼容，语义同 CompatStore）
   */
  constructor(file, options = {}) {
    this.file = file
    this.legacyFile = typeof options.legacyFile === 'string' && options.legacyFile !== '' ? options.legacyFile : null
    this.data = { version: 1, namespaces: {} }
    this.loaded = false
    /** 节流：同一次 tick 内的多次注册合并为一次写盘 */
    this.dirty = false
    this.flushTimer = null
  }

  load() {
    if (this.loaded) return this.data
    this.loaded = true
    try {
      const source =
        existsSync(this.file) || this.legacyFile === null || !existsSync(this.legacyFile) ? this.file : this.legacyFile
      if (existsSync(source)) {
        const raw = JSON.parse(readFileSync(source, 'utf8'))
        if (isObject(raw) && isObject(raw.namespaces)) {
          this.data = { version: 1, namespaces: raw.namespaces }
        }
      }
    } catch {
      // 损坏不致命：以空注册表继续，后续注册会重建
    }
    return this.data
  }

  namespaces() {
    return Object.keys(this.load().namespaces)
  }

  entry(ns) {
    const found = this.load().namespaces[ns]
    return isObject(found) ? found : undefined
  }

  /** 记录一次注册/装段（幂等：同 ns 覆盖，保留首次 registeredAt）。 */
  record(ns, patch) {
    const data = this.load()
    const prev = isObject(data.namespaces[ns]) ? data.namespaces[ns] : undefined
    data.namespaces[ns] = {
      via: patch.via ?? prev?.via ?? 'unknown',
      registeredAt: prev?.registeredAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...(patch.defaults !== undefined ? { defaults: safeClone(patch.defaults) } : prev?.defaults !== undefined ? { defaults: prev.defaults } : {}),
      ...(patch.descriptor !== undefined ? { descriptor: patch.descriptor } : prev?.descriptor !== undefined ? { descriptor: prev.descriptor } : {}),
      ...(patch.ownerHint ? { ownerHint: patch.ownerHint } : prev?.ownerHint ? { ownerHint: prev.ownerHint } : {}),
    }
    this.scheduleFlush()
    return data.namespaces[ns]
  }

  scheduleFlush() {
    this.dirty = true
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, 250)
    if (isFn(this.flushTimer?.unref)) this.flushTimer.unref()
  }

  flush() {
    if (!this.dirty) return false
    this.dirty = false
    return writeFileAtomic(this.file, JSON.stringify(this.data, null, 2))
  }
}

// ─────────────────────────────────────────────────────────────
// 设置镜像：把代管命名空间的有效值落成 profile patch 的条目 config:
// ─────────────────────────────────────────────────────────────

/**
 * 镜像块起止标记（前缀故意与插件自己的托管块区分，互不覆盖）。
 */
export const SETTINGS_MIRROR_BEGIN = '# ══ dsh-protocol-layer: settings-mirror (managed) ══'
export const SETTINGS_MIRROR_END = '# ══ /dsh-protocol-layer: settings-mirror ══'

/**
 * 为什么需要镜像（本文件 CompatStore 注释的必然推论）。
 *
 * 官方写路径只接受「声明了 `.volatile()` 字段的 loader entry」，第三方插件的 Config
 * 没有 volatile 字段 —— 于是：
 *   · 卡片的写入只能落进协议层的兼容存储（store.json）；
 *   · 而插件的**宿主半边**在自己的 `apply()` 里只读一次 loader entry 的 `config`，
 *     既不读兼容存储、也没有任何订阅。
 * 两边彻底脱节：设置页显示得对，插件行为却永远停在 Config 默认值。
 *
 * 实测证据（remote-web-ui）：把设置层 `requirePairingForLan` 改成 false（revision 4
 * 落库成功），宿主 `/api/pair/status` 仍报 true。宿主由此拿到 `autoTunnel: false` /
 * `lanBind: undefined`，于是 `lanBases` 为空、`publicBase` 未设 → 配对相位恒为
 * `lan-required` → `/api/pair/issue` 409 → **二维码根本签不出来**（手机连不上）。
 *
 * 镜像把代管 ns 的有效值写成 profile patch 末尾的同 id 部分重声明：
 *
 *   - id: <ns>
 *     config:
 *       <有效值>
 *
 * 之所以可行：① 「Under the 0.1.7 settings model the namespace IS the Host profile
 * entry id」（remote-web-ui 宿主源码原话），故 ns 直接就是条目 id；② patch 支持同 id
 * 后者生效的部分重声明（本 profile 的 heal 段就是 `- id: pet` + 单字段的写法）。
 * 只镜像**已在 patch 里声明过的 id**，绝不为未知 ns 凭空造条目。
 *
 * 生效时机：patch 在装配时读取，因此镜像对**下一次装配**生效（本进程内已有 fiber 不变）。
 */

/** YAML 标量：能裸写就裸写，否则 JSON 引号（够覆盖本仓库设置值的形态）。 */
function yamlScalar(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null'
  const text = String(value)
  const unsafeStart = /^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(text)
  const hasMeta = /:\s|#\s|\n|\t/.test(text)
  if (text !== '' && !unsafeStart && !hasMeta) return text
  return JSON.stringify(text)
}

/** 把 JSON 兼容值渲染成 YAML 块。 */
function yamlBlock(value, indent) {
  const pad = ' '.repeat(indent)
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]\n`
    let out = ''
    for (const item of value) {
      if (isObject(item) || Array.isArray(item)) out += `${pad}-\n${yamlBlock(item, indent + 2)}`
      else out += `${pad}- ${yamlScalar(item)}\n`
    }
    return out
  }
  if (isObject(value)) {
    const keys = Object.keys(value)
    if (keys.length === 0) return `${pad}{}\n`
    let out = ''
    for (const key of keys) {
      const item = value[key]
      if (isObject(item) || Array.isArray(item)) out += `${pad}${yamlScalar(key)}:\n${yamlBlock(item, indent + 2)}`
      else out += `${pad}${yamlScalar(key)}: ${yamlScalar(item)}\n`
    }
    return out
  }
  return `${pad}${yamlScalar(value)}\n`
}

/**
 * 去掉既有的镜像块（含其上一空行），返回剩余内容。
 *
 * 返回 `null` 表示「BEGIN 存在但 END 缺失」——此时无法安全剥离。
 * 旧实现在 END 缺失时按 `content.slice(0, begin)` 返回，等于把 BEGIN 之后的
 * 全部内容当作镜像块丢弃。2026-11-19 实测本机 profiles/web/cordis.patch.yml
 * 第 1663 行正是只有 BEGIN、无 END，且其后 224 个条目里有手工追加的
 * preset / model / 皮肤 / 以及协议层自身的装配声明；直接运行 bin 会连带删除
 * 1663–3559 共约 1897 行。故改为拒绝改写，由调用方报错退出。
 */
export function stripSettingsMirrorBlock(content) {
  const begin = content.indexOf(SETTINGS_MIRROR_BEGIN)
  if (begin === -1) return content
  const end = content.indexOf(SETTINGS_MIRROR_END, begin)
  if (end === -1) return null
  return content.slice(0, begin).replace(/\n+$/, '\n') + content.slice(end + SETTINGS_MIRROR_END.length).replace(/^\n+/, '')
}

/** patch 里已声明过的条目 id 集合（只认顶层 `- id: x`）。 */
export function declaredEntryIds(content) {
  const ids = new Set()
  const re = /^[ \t]*-[ \t]*id:[ \t]*['"]?([A-Za-z0-9][A-Za-z0-9._-]*)['"]?[ \t]*$/gm
  let match
  while ((match = re.exec(content)) !== null) ids.add(match[1])
  return ids
}

/**
 * 解析 patch 的**顶层**条目（列 0 的 `- id: x` 起，到下一个同级条目为止）。
 *
 * 只需两项信息：
 *   · `name`   —— 该条目装配的包名（家族直挂条目就是插件包名）；
 *   · `plugin` —— 家族 shell 行的 `config.plugin`（shell 用 `ctx.plugin(pkg, config.config)`）。
 * 有了它们才能对同一个插件包的**两种装配形态**都写对位置。
 *
 * @param {string} content - patch 文本。
 * @returns {Map<string, {name?: string, plugin?: string}>}
 */
export function parsePatchEntries(content) {
  const entries = new Map()
  const lines = String(content).split('\n')
  let current = null
  let currentIndent = 0
  let block = []
  const flush = () => {
    if (current === null) return
    const info = entries.get(current) ?? {}
    for (const line of block) {
      const nameMatch = /^[ \t]+name:[ \t]*['"]?([^'"\n#]+?)['"]?[ \t]*$/.exec(line)
      if (nameMatch !== null && info.name === undefined) { info.name = nameMatch[1].trim(); continue }
      const pluginMatch = /^[ \t]+plugin:[ \t]*['"]?([^'"\n#]+?)['"]?[ \t]*$/.exec(line)
      if (pluginMatch !== null && info.plugin === undefined) info.plugin = pluginMatch[1].trim()
    }
    entries.set(current, info)
    current = null
    block = []
  }
  for (const line of lines) {
    // 兼容两种声明形态：顶层 `- id: x` 与 `- insert:` 下缩进的 `    - id: x`。
    const idMatch = /^([ \t]*)-[ \t]*id:[ \t]*['"]?([A-Za-z0-9][A-Za-z0-9._-]*)['"]?[ \t]*$/.exec(line)
    if (idMatch !== null) {
      const indent = idMatch[1].length
      if (current !== null && indent <= currentIndent) flush()
      current = idMatch[2]
      currentIndent = indent
      block = []
      continue
    }
    // 回到列 0 的非缩进行 = 离开本条目块。
    if (/^[^\s#]/.test(line)) { flush(); continue }
    if (current !== null) block.push(line)
  }
  flush()
  return entries
}

/**
 * 收集条目元信息：profile patch ＋ 各级 bundle patch 的 `config.plugin` 映射。
 *
 * 为什么必须合并 bundle 层：家族的 `web-ui-<x>` shell 行由 `@linxin666/dsh-web-all`
 * 自己的 cordis.patch.yml 用 `- insert:` 声明，profile patch 里只看得见它的 `name`；
 * 而 shell 的装配契约是 `ctx.plugin(pkg, config.config)` —— 只有拿到 `config.plugin`
 * 才知道某个 shell 行装的是哪个插件包，从而把设置写到 `config.config` 下。
 *
 * 合并顺序：bundle 在前、profile 在后（后者覆盖前者），与装配层的层叠方向一致。
 *
 * @param {object} params
 * @param {string} params.dshHome - $DSH_HOME。
 * @param {string} params.profile - profile 名。
 * @returns {Map<string, {name?: string, plugin?: string}>}
 */
export function collectEntryMeta({ dshHome, profile }) {
  const profileDir = join(dshHome, 'profiles', profile)
  const files = []
  const modulesDir = join(profileDir, 'node_modules')
  const pushIfFile = (file) => { try { if (existsSync(file)) files.push(file) } catch { /* 忽略 */ } }
  try {
    for (const name of readdirSync(modulesDir)) {
      if (name.startsWith('@')) {
        try {
          for (const scoped of readdirSync(join(modulesDir, name))) pushIfFile(join(modulesDir, name, scoped, 'cordis.patch.yml'))
        } catch { /* 忽略 */ }
      } else {
        pushIfFile(join(modulesDir, name, 'cordis.patch.yml'))
      }
    }
  } catch { /* node_modules 不可读：只靠 profile patch */ }
  files.push(join(profileDir, 'cordis.patch.yml'))
  const meta = new Map()
  for (const file of files) {
    let parsed
    try {
      parsed = parsePatchEntries(readFileSync(file, 'utf8'))
    } catch { continue }
    for (const [id, info] of parsed) {
      const prev = meta.get(id) ?? {}
      meta.set(id, {
        ...(info.name !== undefined ? { name: info.name } : prev.name !== undefined ? { name: prev.name } : {}),
        ...(info.plugin !== undefined ? { plugin: info.plugin } : prev.plugin !== undefined ? { plugin: prev.plugin } : {}),
      })
    }
  }
  return meta
}

/**
 * 一个命名空间的镜像目标：直挂条目（id === ns）＋指向同一个插件包的 shell 条目。
 *
 * 为什么两种都要写：家族的 `web-ui-<x>` 行是 shell，它执行
 * `ctx.plugin(pkg, config?.config)` —— 值必须挂在它的 `config.config` 下；而独立包
 * 条目（id === ns）则直接吃顶层 `config`。两者哪个先 apply 取决于装配顺序，
 * 只写一处就可能落空。
 */
function mirrorTargets(ns, entries) {
  const targets = []
  const direct = entries.get(ns)
  const pkg = direct?.name
  if (direct !== undefined) targets.push({ id: ns, shell: false })
  if (pkg !== undefined) {
    for (const [id, info] of entries) {
      if (id === ns) continue
      if (info.plugin !== undefined && info.plugin === pkg) {
        targets.push({ id, shell: true, plugin: info.plugin })
      }
    }
  }
  return targets
}

/**
 * 把 `values`（ns → 有效值）镜像进 profile patch 的 config: 块（幂等、原子写）。
 *
 * @param {object} params
 * @param {string} params.dshHome - $DSH_HOME。
 * @param {string} params.profile - profile 名（如 'web'）。
 * @param {object} params.values - ns → 值。
 * @param {(text: string) => void} [params.log] - 日志回调。
 * @returns {{status: string, file: string, mirrored?: string[], skipped?: string[]}}
 */
export function mirrorSettingsToPatch({ dshHome, profile, values, log, dryRun, entryMeta }) {
  const file = join(dshHome, 'profiles', profile, 'cordis.patch.yml')
  if (!existsSync(file)) return { status: 'patch-absent', file }
  let content
  try {
    content = readFileSync(file, 'utf8')
  } catch (err) {
    return { status: 'read-failed', file, error: describeError(err) }
  }
  const declared = declaredEntryIds(content)
  const entries = entryMeta instanceof Map ? entryMeta : parsePatchEntries(content)
  const mirrored = []
  const skipped = []
  const blocks = []
  for (const ns of Object.keys(isObject(values) ? values : {}).sort()) {
    const value = values[ns]
    if (!isObject(value) || Object.keys(value).length === 0) { skipped.push(`${ns}:empty`); continue }
    if (!declared.has(ns)) { skipped.push(`${ns}:no-entry`); continue }
    for (const target of mirrorTargets(ns, entries)) {
      // id 一律加引号：YAML 解析后同值（patch 语义不受影响），但 `dsh-local-supervisor`
      // 的自动看守用 `^- id:\s*<id>\s*$` 判断「该条目是否已存在」，引号可让它不误判
      // 成「已写过」而放弃对真正失控的插件写 disabled —— 保住那道安全网。
      const idText = JSON.stringify(String(target.id))
      if (target.shell === true) {
        blocks.push(`- id: ${idText}\n  config:\n    plugin: ${yamlScalar(target.plugin)}\n    config:\n${yamlBlock(value, 6)}`)
        mirrored.push(`${target.id}(shell)`)
      } else {
        blocks.push(`- id: ${idText}\n  config:\n${yamlBlock(value, 4)}`)
        mirrored.push(target.id)
      }
    }
  }
  const base = stripSettingsMirrorBlock(content)
  if (base === null) return { status: 'mirror-unterminated', file, mirrored, skipped }
  const stripped = base.replace(/\[\s*\]\s*$/, '').trimEnd()
  const body = blocks.length === 0
    ? ''
    : `${SETTINGS_MIRROR_BEGIN}\n# 代管命名空间（第三方插件）的有效值镜像：官方写路径拒绝无 .volatile() 字段的 Config，\n# 值只能落协议层兼容存储，而插件宿主半边只读本文件的 entry config —— 镜像即两者的桥。\n# 同 id 后者生效，故置于文件末尾。由 dsh-protocol-layer 自动维护，请勿手改。\n${blocks.join('')}${SETTINGS_MIRROR_END}\n`
  const next = body === '' ? `${stripped}\n` : `${stripped}\n\n${body}`
  if (next === content) return { status: 'unchanged', file, mirrored, skipped }
  if (dryRun === true) return { status: 'dry-run', file, mirrored, skipped, preview: body }
  const ok = writeFileAtomic(file, next)
  if (!ok) return { status: 'write-failed', file, mirrored, skipped }
  if (isFn(log)) log(`设置镜像已更新：${mirrored.length} 个命名空间 → ${file}`)
  return { status: 'mirrored', file, mirrored, skipped }
}

// ─────────────────────────────────────────────────────────────
// 协议层主体
// ─────────────────────────────────────────────────────────────

export class ProtocolLayer {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.options = { ...DEFAULT_OPTIONS, ...(isObject(options) ? options : {}) }
    const home = resolveDshHome()
    /**
     * 批次 4（2026-09-29）：数据目录**按 profile 隔离**。
     *
     * 事故背景：`dataDir` 原为写死的 `<DSH_HOME>/protocol-layer` 根目录，而本插件在
     * web 与 desktop 两个 profile 都已装配 —— 两个实例轮流覆盖对方的
     * store.json / status.json / registry.json / capabilities.json / unknowns.json
     * 与 snapshots/（已实测确认）。
     *
     * 现在：数据根 = `<DSH_HOME>/protocol-layer/profiles/<profile>`，profile 由
     * `resolveRollbackPaths` 用**唯一一条解析链**得出（options.profile → basename(profileDir)
     * → DSH_PROFILE → 'web' 兜底），因此宿主、带外 CLI、监督层读到的必然是同一目录。
     *
     * 迁移兼容：新路径优先读；新路径不存在时**回落读**旧根同名文件（只读，不删不搬），
     * 写入一律只落新路径。旧根内容清单与逐文件处置见 README。
     */
    this.rollbackPaths = resolveRollbackPaths({
      dshHome: home,
      profile: this.options.profile ?? undefined,
      profileDir: this.options.profileDir ?? undefined,
      dataDir: this.options.dataDir ?? undefined,
      layerDir: this.options.layerDir ?? undefined,
    })
    const dataDir = this.rollbackPaths.dataDir
    /** 旧口径根目录（<DSH_HOME>/protocol-layer）：仅作回落读来源，永不写。 */
    const legacyDataDir = this.rollbackPaths.legacyDataDir
    this.store = new CompatStore(this.options.storeFile ?? join(dataDir, 'store.json'), {
      legacyFile: join(legacyDataDir, 'store.json'),
    })
    this.statusFile = this.options.statusFile ?? join(dataDir, 'status.json')
    /** 批次 1：注册关系持久化 —— 热重载后回放，避免 ownedNamespaces 丢失（补 D4） */
    this.registry = new RegistryStore(this.options.registryFile ?? join(dataDir, 'registry.json'), {
      legacyFile: join(legacyDataDir, 'registry.json'),
    })
    /** 批次 1：能力探测结果与未覆盖断裂面（方案 §5.A 的落盘证据） */
    this.capabilitiesFile = this.options.capabilitiesFile ?? join(dataDir, 'capabilities.json')
    this.unknownsFile = this.options.unknownsFile ?? join(dataDir, 'unknowns.json')

    /** ns → schema：插件声明的 Config（describe 的 schema 字段来源） */
    this.schemas = new Map()
    /** ns → descriptor.schema JSON：registry.json 回放出来的 schema（无活对象时的退路） */
    this.registrySchemas = new Map()
    /** 装配路径与证据（批次 1） */
    this.engine = null
    this.engineMode = this.options.engine === 'legacy' ? 'legacy' : 'rules'
    this.engineDegraded = false
    this.engineDegradeReason = null
    this.capabilities = null
    this.unknowns = null
    this.registryReplay = null
    /** 批次 3：还原点仓库（与带外 CLI / 监督层共用同一份 resolvePaths 口径）；批次 4 起已在上方按 profile 解析 */
    /** 最近一次 fiber 健康采集（进 status.json，也作为快照第 4 项的基准） */
    this.healthSnapshot = null
    this.lastSnapshot = null
    this.snapshotTimer = null

    /** ns → Set<listener>：scope.subscribe / scope.watch / installSection.options.onChange */
    this.listeners = new Map()
    /** ns → { value, revision }：官方 settings.describe() 的最近一次快照 */
    this.official = new Map()
    /** ns → 值：插件通过 register(options.base) / installSection(value) 声明的兜底默认值 */
    this.defaults = new Map()
    /** P6：确认由协议层代管的命名空间（describe 追加与写路径分流都以此为准） */
    this.ownedNamespaces = new Set()
    /** P6：被包装的官方方法 → 原始实现（防递归，并保证热重载可重复接管） */
    this.officialImpl = new Map()

    this.started = false
    this.primed = false
    this.timer = null
    this.polls = 0
    /** 最近若干次协议面调用记录（诊断用）：谁在什么时候用了协议层的哪一面 */
    this.activity = []
    this.lastOfficialError = null
    this.stats = {
      scopesCreated: 0,
      reads: 0,
      writes: 0,
      officialWrites: 0,
      storeWrites: 0,
      changeEvents: 0,
      bridgedMethods: [],
      wrappedMethods: [],
      alreadyPresentMethods: [],
    }
  }

  // ── 生命周期 ────────────────────────────────────────────────

  /**
   * 启动 —— 批次 1 起为「装配路径分发器」。
   *
   * rules 路径：能力探测 → 注册表回放 → 规则表逐条 bridge/yield → 自检 → 落盘证据；
   *             整体异常时自动退回 legacy 并记录告警（协议层在启动关键路径上，
   *             绝不能成为新的起不来原因）。
   * legacy 路径：迁移前的硬编码调用顺序（bridge → provide → refresh），行为不变。
   */
  start() {
    if (this.started) return
    this.started = true
    this.store.load()
    this.registry.load()

    // 注册关系回放：必须赶在任何插件再次调用 register/installSection 之前完成，
    // 否则热重载后 ownedNamespaces 会丢（实测 21 → 1）。
    this.replayRegistry()

    if (this.engineMode === 'rules') {
      try {
        const engine = new CompatEngine(this)
        this.engine = engine
        engine.start()
      } catch (err) {
        this.engineDegraded = true
        this.engineDegradeReason = describeError(err)
        this.engineMode = 'legacy'
        this.log(`规则引擎装配异常，已自动退回 legacy 实现：${this.engineDegradeReason}`, 'error')
        this.startLegacyPhases()
      }
    } else {
      this.startLegacyPhases()
    }

    this.afterStart()
  }

  /** 迁移前的装配顺序（legacy 路径，也是规则引擎降级后的退路）。 */
  startLegacyPhases() {
    this.bridgeSettingsMethods()
    this.provideSettingsScope()
    this.refreshOfficial({ notify: false })
  }

  /** 两条路径共用的收尾：轮询、状态落盘、日志。 */
  afterStart() {
    const interval = Number(this.options.pollIntervalMs)
    if (Number.isFinite(interval) && interval > 0) {
      this.timer = setInterval(() => {
        this.polls += 1
        try {
          this.refreshOfficial({ notify: true })
        } catch (err) {
          this.lastOfficialError = describeError(err)
        }
        // 持续刷新状态文件：协议面的调用发生在任意时刻，只有定期落盘才能被外部观测到
        if (this.polls % 5 === 0) this.writeStatus()
      }, interval)
      // 不要因为协议层的定时器让进程无法退出
      if (isFn(this.timer.unref)) this.timer.unref()
    }

    this.registry.flush()
    // 启动镜像一次：把兼容存储里**既有**的有效值落成 patch 的 config 块，
    // 使它们在下一次装配时真正到达插件宿主半边（本进程内已有 fiber 不变）。
    // 放在 registry 回放之后 —— 回放决定 ownedNamespaces，镜像按 id 命中。
    try {
      this.mirrorSettings()
    } catch (err) {
      this.log(`启动设置镜像失败（不影响运行）：${describeError(err)}`, 'warn')
    }
    // 批次 3：采集一次全插件 fiber 健康 —— 既是 status.json 的证据字段，
    // 也是还原点第 4 项（全插件 fiber 健康）的比对基准
    try {
      this.healthSnapshot = this.collectHealth()
    } catch (err) {
      this.healthSnapshot = null
      this.log(`fiber 健康采集失败（不影响运行）：${describeError(err)}`, 'error')
    }
    this.maybeSnapshotOnStart()
    this.writeStatus()
    this.log(
      `已就绪 · 路径=${this.engineMode}${this.engineDegraded ? '(已降级)' : ''}` +
        ` · 桥接方法=[${this.stats.bridgedMethods.join(', ') || '无'}]` +
        ` · 已存在方法=[${this.stats.alreadyPresentMethods.join(', ') || '无'}]` +
        ` · 回放=${this.registryReplay ? this.registryReplay.replayed : 0}/${this.registry.namespaces().length}` +
        ` · 存储={${this.store.file}}`,
    )
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer)
      this.snapshotTimer = null
    }
    // 释放重建出来的 settingsScope，让本体将来若自行提供该服务时不被占位
    if (isFn(this.settingsScopeDispose)) {
      try {
        this.settingsScopeDispose()
      } catch {
        /* 卸载失败不影响本体 */
      }
      this.settingsScopeDispose = null
    }
    this.listeners.clear()
    // 注册关系是持久资产：卸载前落盘，供下一次（或热重载后的）实例回放
    try {
      this.registry.flush()
    } catch {
      /* 落盘失败不影响卸载 */
    }
    this.started = false
  }

  // ── 日志 ────────────────────────────────────────────────────

  log(message, level = 'info') {
    const text = `[protocol-layer] ${message}`
    const logger = this.ctx?.logger
    try {
      if (logger && isFn(logger[level])) return logger[level](text)
      if (logger && isFn(logger.info)) return logger.info(text)
    } catch {
      /* 日志失败不影响主流程 */
    }
    if (level === 'error' || this.options.verbose) console.log(text)
  }

  /** 记录一次协议面调用（环形缓冲最近 80 条）；这是「协议层是否真被用上」的直接证据。 */
  note(kind, ns) {
    this.activity.push({ at: new Date().toISOString(), kind, ns })
    if (this.activity.length > 80) this.activity.splice(0, this.activity.length - 80)
  }

  // ── 官方 settings 服务访问 ──────────────────────────────────

  /** 读取官方 settings 服务实例；不可用时返回 undefined（不抛错）。 */
  getSettings() {
    try {
      const direct = this.ctx?.settings
      if (direct) return direct
    } catch {
      /* 未注入时访问会抛错，忽略 */
    }
    try {
      return this.ctx?.get?.('settings', false)
    } catch {
      return undefined
    }
  }

  /** 拉取官方 describe() 结果，缓存为 ns → {value, revision}。 */
  refreshOfficial({ notify = true } = {}) {
    const settings = this.getSettings()
    if (!settings || !isFn(settings.describe)) return false
    let rows
    try {
      rows = settings.describe()
    } catch (err) {
      this.lastOfficialError = describeError(err)
      return false
    }
    if (!Array.isArray(rows)) return false

    const changed = []
    const seen = new Set()
    for (const row of rows) {
      const ns = isObject(row) ? row.ns : undefined
      if (typeof ns !== 'string' || ns === '') continue
      /**
       * P6：包装后的 describe 也会吐出协议层自己追加的 descriptor。那些不是「官方值」，
       * 不能进 official 缓存 —— 否则 snapshot() 会把兼容存储里的值标成 source: 'settings'，
       * 也会让 report() 的 officialNamespaces 混入代管 ns。
       */
      if (this.isBridgedNamespace(ns)) continue
      seen.add(ns)
      const next = { value: row.value, revision: Number.isFinite(row.revision) ? row.revision : 0 }
      const prev = this.official.get(ns)
      if (!prev || prev.revision !== next.revision) {
        this.official.set(ns, next)
        changed.push(ns)
      }
    }
    // 官方删掉的命名空间也要从缓存里清掉，避免返回陈旧值
    for (const ns of [...this.official.keys()]) {
      if (!seen.has(ns)) {
        this.official.delete(ns)
        changed.push(ns)
      }
    }

    this.lastOfficialError = null
    if (this.primed && notify) for (const ns of changed) this.emitChange(ns)
    this.primed = true
    return changed.length > 0
  }

  // ── P1：settingsScope 服务 ──────────────────────────────────

  /**
   * 在宿主 ctx 上重建 `settingsScope` 服务。
   *
   * 消费方契约（普查自 9 个包 / 108 处调用点）：
   *   `(ctx.get("webUiSettings") ?? ctx.settingsScope).bind({ namespace: X })`
   *   → scope{ getSnapshot() → { status, value }, subscribe(cb) → dispose }
   *
   * 若本体将来把 settingsScope 加回来，provide 会因重名抛错，协议层捕获后让位。
   */
  provideSettingsScope() {
    const service = {
      /** 标记：便于运行期识别这是协议层重建的兼容面 */
      __protocolLayer: PROTOCOL_LAYER_VERSION,
      bind: (spec) => this.bind(spec),
      /** 列出当前已产生过的 scope 命名空间（诊断用） */
      namespaces: () => this.scopeNamespaces(),
      /** 兼容个别插件对 scope 工厂的直接调用 */
      scope: (ns) => this.createScope(ns),
    }

    try {
      const dispose = this.ctx.provide('settingsScope', service, () => true)
      this.settingsScopeDispose = isFn(dispose) ? dispose : null
      this.log('settingsScope 服务已提供（协议层重建）')
      return true
    } catch (err) {
      // 最典型的原因：本体已经自己提供了 settingsScope —— 那就不需要协议层了
      this.log(`settingsScope 未提供（本体内已有可用实现，协议层让位）：${describeError(err)}`, 'info')
      return false
    }
  }

  /** settingsScope.bind(spec) —— 容错解析 spec.namespace。 */
  bind(spec) {
    const ns = this.namespaceOf(spec)
    if (ns === undefined) {
      throw new Error('settingsScope.bind: 缺少 spec.namespace')
    }
    return this.createScope(ns, 'settingsScope.bind')
  }

  namespaceOf(spec) {
    if (typeof spec === 'string' && spec !== '') return spec
    if (isObject(spec)) {
      for (const key of ['namespace', 'ns', 'id', 'name']) {
        const v = spec[key]
        if (typeof v === 'string' && v !== '') return v
      }
    }
    return undefined
  }

  /**
   * 构造兼容 scope。
   *
   * 同时实现两套历史契约，插件用哪一套都能工作：
   *   · settingsScope 契约：getSnapshot() / subscribe(cb)
   *   · settings.register 契约：get() / watch(cb)
   */
  createScope(ns, via = 'scope') {
    this.stats.scopesCreated += 1
    this.note(via, ns)
    const layer = this
    return {
      namespace: ns,
      // — settingsScope 契约 —
      getSnapshot() {
        return layer.snapshot(ns)
      },
      subscribe(callback) {
        return layer.subscribe(ns, callback)
      },
      // — settings.register 契约 —
      get() {
        const value = layer.snapshot(ns).value
        // 旧契约返回「已按 schema 填好默认值的对象」。即使官方视图、兼容存储、
        // 声明默认值三者都没有，也必须给一个对象：消费方写的是
        // `scope.get().<字段>`（通常没有可选链），返回 undefined 会让它们抛
        // `Cannot read properties of undefined` 并连带把整个 fiber 打挂。
        return value === undefined || value === null ? {} : value
      },
      watch(callback) {
        return layer.subscribe(ns, callback)
      },
      // — 杂项兼容 —
      load() {
        layer.refreshOfficial({ notify: true })
        return layer.snapshot(ns)
      },
      revision() {
        return layer.snapshot(ns).revision
      },
    }
  }

  scopeNamespaces() {
    return [...new Set([...this.listeners.keys(), ...this.official.keys(), ...this.store.namespaces(), ...this.defaults.keys()])]
  }

  /** 当前值快照：官方 settings → 协议层存储 → 插件声明的默认值。 */
  snapshot(ns) {
    this.stats.reads += 1
    const officialRow = this.official.get(ns)
    if (officialRow && officialRow.value !== undefined) {
      return { status: 'ready', value: officialRow.value, revision: officialRow.revision, source: 'settings' }
    }
    const stored = this.store.entry(ns)
    if (stored && stored.value !== undefined) {
      return {
        status: 'ready',
        value: stored.value,
        revision: Number.isFinite(stored.revision) ? stored.revision : 0,
        source: 'protocol-store',
      }
    }
    if (this.defaults.has(ns)) {
      return { status: 'ready', value: safeClone(this.defaults.get(ns)), revision: 0, source: 'declared-default' }
    }
    return { status: 'ready', value: undefined, revision: 0, source: 'empty' }
  }

  // ── 变更通知 ────────────────────────────────────────────────

  subscribe(ns, callback) {
    if (!isFn(callback)) return () => {}
    let set = this.listeners.get(ns)
    if (!set) {
      set = new Set()
      this.listeners.set(ns, set)
    }
    set.add(callback)
    return () => {
      set.delete(callback)
      if (set.size === 0) this.listeners.delete(ns)
    }
  }

  /** 通知某个命名空间（以及关心全部变更的 `*` 监听者）发生变化。 */
  emitChange(ns) {
    for (const key of [ns, '*']) {
      const set = this.listeners.get(key)
      if (!set) continue
      for (const callback of [...set]) {
        try {
          callback()
          this.stats.changeEvents += 1
        } catch (err) {
          this.log(`监听器异常（ns=${key}）：${describeError(err)}`, 'error')
        }
      }
    }
  }

  // ── P2–P5：settings 方法面桥接 ──────────────────────────────

  /**
   * 方法面实现表 —— **单点定义**：legacy 路径（bridgeSettingsMethods）
   * 与规则表（rules.js 的 P2–P5 / P6-merge）都从这里取实现，因此两条路径行为等价。
   */
  bridgeImpls() {
    return {
      /** P2: settings.register(ns, schema, options) → scope{ get(), watch() } */
      register: (ns, schema, options) => this.registerNamespace(ns, schema, options),
      /** P3: settings.installSection(ownerCtx, ns, schema, value, options) */
      installSection: (ownerCtx, ns, schema, value, options) => this.installSection(ownerCtx, ns, schema, value, options),
      /** P4: settings.get(ns) → value */
      get: (ns) => {
        this.stats.reads += 1
        return this.snapshot(ns).value
      },
      /** P5: settings.set(ns, value) */
      set: (ns, value) => this.write(ns, value),
      /** P6-merge: describe(options) —— 官方视图 + 协议层代管命名空间 */
      describe: (options) => this.describeBridged(options),
      /** P6-merge: mutate(ns, ops, expectedRevision) —— 代管 ns 落兼容存储，其余走官方 */
      mutate: (ns, ops, expectedRevision) => this.mutateBridged(ns, ops, expectedRevision),
      /** P6-merge: update(ns, patch, expectedRevision) */
      update: (ns, patch, expectedRevision) => this.updateBridged(ns, patch, expectedRevision),
      /** P6-merge: replace(ns, section, expectedRevision) */
      replace: (ns, section, expectedRevision) => this.replaceBridged(ns, section, expectedRevision),
    }
  }

  /**
   * legacy 路径：一次性桥接全部方法面（迁移前的实现，保留为退路）。
   *
   * 只在方法**确实缺失**时补 —— 本体一旦自行加回，协议层自动让位，
   * 保证协议层永远只是「垫片」而不是「替代实现」。
   */
  bridgeSettingsMethods() {
    const settings = this.getSettings()
    if (!settings) {
      this.log('未取到 settings 服务实例，方法面桥接跳过', 'error')
      return false
    }
    const impls = this.bridgeImpls()
    for (const [method, impl] of Object.entries(impls)) this.bridgeSettingsMethod(method, impl)
    return true
  }

  /**
   * 桥接**单个**方法 —— 规则表逐条驱动的最小单元。
   *
   * 判别依据 = 属性归属（比标记位更可靠）：
   *   · 本体自带的方法定义在 SettingsForms.prototype 上 → 不是实例自有属性
   *   · 协议层装的方法用 defineProperty 挂在实例上 → 是实例自有属性 → 由本代接管
   * 补充组（register/installSection/get/set）：本体已有实现就让位。
   * 包装组（describe/mutate/update/replace）：本体已有实现正是包装对象 ——
   *   剥掉上一代包装后记下原始函数，再装本代包装，故升级协议层不必重启。
   *
   * @returns {{status:'bridged'|'yield'|'error'|'no-settings', error?:string}}
   */
  bridgeSettingsMethod(method, impl) {
    const settings = this.getSettings()
    if (!settings) return { status: 'no-settings' }
    if (!isFn(impl)) return { status: 'error', error: `未提供实现：${method}` }

    const existing = settings[method]
    const isInstanceOwn = Object.prototype.hasOwnProperty.call(settings, method)
    const wrapping = WRAPPED_METHODS.includes(method)
    if (isFn(existing) && !isInstanceOwn && !wrapping) {
      this.stats.alreadyPresentMethods.push(method)
      return { status: 'yield' }
    }

    let original = existing
    if (wrapping) {
      if (isFn(existing) && isFn(existing[ORIGINAL_MARK])) original = existing[ORIGINAL_MARK]
      if (isFn(original)) this.officialImpl.set(method, original)
    }

    try {
      Object.defineProperty(impl, BRIDGE_MARK, { value: true, enumerable: false })
      if (wrapping && isFn(original)) {
        Object.defineProperty(impl, ORIGINAL_MARK, { value: original, enumerable: false })
      }
      Object.defineProperty(settings, method, {
        value: impl,
        writable: true,
        configurable: true,
        enumerable: false,
      })
      this.stats.bridgedMethods.push(method)
      if (wrapping) this.stats.wrappedMethods.push(method)
      return { status: 'bridged' }
    } catch (err) {
      const message = describeError(err)
      this.log(`方法面桥接失败：${method} —— ${message}`, 'error')
      return { status: 'error', error: message }
    }
  }

  // ── P6 实现：官方 settings 视图合并 ─────────────────────────

  /**
   * 包装官方 `describe(options)`：先取官方结果，再把协议层代管的命名空间
   * 按官方 descriptor 形态追加进去。
   *
   * 为什么必须包装：新版 settings 服务的命名空间来自 loader entry 的
   * `fiber.runtime.Config`，只有声明了 volatile 字段的条目才会被收录；第三方插件
   * 仍走旧 API `settings.register(ns, schema)`，协议层接住后值只落在兼容存储里，
   * 官方视图看不到 —— 于是 web-ui-settings 的 bridge 里 `allowlisted()` 把
   * describe 结果的 ns 当作「已注册」集合，与客户端拿到的 namespaces 一起成为空集，
   * 设置卡片随即进入自己的错误边界。包装 describe 是这条链上唯一的收口点。
   */
  describeBridged(options) {
    const rows = []
    const official = this.officialImpl.get('describe')
    if (isFn(official)) {
      try {
        const raw = official.call(this.getSettings(), options)
        if (Array.isArray(raw)) rows.push(...raw)
      } catch (err) {
        this.lastOfficialError = describeError(err)
      }
    }
    /**
     * 候选 = 本代注册确认的代管 ns ∪ 兼容存储里已持久化的 ns **∪ 持久化注册表**。
     *
     * 2026-09-30 补充第三项：热重载协议层会换新实例，`ownedNamespaces` 是实例内存态，
     * 而其他插件的 fiber 仍在、不会重新调 register/installSection，于是它清空。
     * registry 回放虽然把 25 个 ns 的 schema/defaults 都装回来了，却没有回填
     * ownedNamespaces —— 那些「值没落进兼容存储」的 ns（如 doctor）就从 describe 里彻底
     * 消失，设置页对应卡片跟着不见（本次实测：热重载后 doctor 卡片消失）。
     * 计入 registry.namespaces() 后，回放即可独立支撑描述面，热重载不再丢设置项。
     */
    const bridged = new Set([
      ...this.ownedNamespaces,
      ...this.store.namespaces(),
      ...this.registry.namespaces(),
    ])
    /**
     * 2026-09-30：官方 describe 里**同名**的 entry 行必须由协议层接管。
     *
     * 事故：profile patch 里同时存在 `- id: remote-web-ui`（带 config 的官方 entry）
     * 与协议层代管的同名 ns。官方行被上面的 rows.push(...raw) 原样保留，于是设置页
     * 读到的是**官方 revision（0）**；而保存经 mutateBridged → editBridged 校验的是
     * **兼容存储的 revision（5）**。同一个 ns、两个计数器，保存必然被拒：
     *   settings 版本冲突：ns=remote-web-ui 期望 revision 0，实际 5
     * 覆盖之后，describe 与写校验都出自 mergedValue，栅栏不再误拒。
     */
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const ns = isObject(row) ? row.ns : undefined
      if (typeof ns !== 'string' || !isObject(row) || !bridged.has(ns)) continue
      /**
       * 只统一 value 与 revision，**保留官方行的 schema/base/secrets**：
       * 设置页的字段渲染仍按官方 schema，而读到的值与写校验的 revision 都出自
       * 协议层 mergedValue —— 读写同源，同时不冒协议层 schema 缺失导致卡片退化的风险。
       */
      const merged = this.mergedValue(ns)
      rows[i] = {
        ...row,
        revision: merged.revision,
        ...(merged.value === undefined ? {} : { value: merged.value, user: merged.value }),
      }
    }
    const seen = new Set()
    for (const row of rows) {
      const ns = isObject(row) ? row.ns : undefined
      if (typeof ns === 'string') seen.add(ns)
    }
    for (const ns of bridged) {
      if (seen.has(ns)) continue
      rows.push(this.descriptorFor(ns))
    }
    return rows
  }

  /** 合一个与官方同形态的 descriptor（字段取自官方 describe 的实测输出）。 */
  descriptorFor(ns) {
    const { value, revision } = this.mergedValue(ns)
    return {
      autoGenerate: true,
      ns,
      schema: this.schemaJsonFor(ns),
      revision,
      applies: 'live',
      value,
      base: this.defaults.has(ns) ? safeClone(this.defaults.get(ns)) : {},
      user: value,
      secrets: [],
    }
  }

  /**
   * descriptor.schema 的来源（批次 1）：本代插件的**活 schema** 优先；
   * 热重载后没有活对象，则用 registry.json 回放出的 schema JSON —— 保证
   * 「重载 → 设置页不空、也不丢 schema」。
   */
  schemaJsonFor(ns) {
    const live = this.schemas.get(ns)
    if (live !== undefined) return schemaToJson(live)
    const replayed = this.registrySchemas.get(ns)
    if (replayed !== undefined) return replayed
    return {}
  }

  /**
   * 内部取值：官方 → 兼容存储 → 声明默认（与 snapshot 同序，但不计 reads 统计）。
   * unifyBridgedRevision 开启时，代管 ns 跳过官方缓存，恒以兼容存储为唯一来源 ——
   * 这是「设置页 describe 的 revision」与「写路径 editBridged 校验的 revision」同源的保证。
   */
  mergedValue(ns) {
    const unifiedBridged = this.options.unifyBridgedRevision === true && this.isBridgedNamespace(ns)
    const officialRow = unifiedBridged ? undefined : this.official.get(ns)
    if (officialRow && officialRow.value !== undefined) {
      return {
        value: officialRow.value,
        revision: Number.isFinite(officialRow.revision) ? officialRow.revision : 0,
      }
    }
    const stored = this.store.entry(ns)
    if (stored && stored.value !== undefined) {
      return { value: stored.value, revision: Number.isFinite(stored.revision) ? stored.revision : 0 }
    }
    if (this.defaults.has(ns)) return { value: safeClone(this.defaults.get(ns)), revision: 0 }
    return { value: undefined, revision: 0 }
  }

  /** ns 是否由协议层代管 —— 写路径分流的唯一判据。 */
  isBridgedNamespace(ns) {
    if (typeof ns !== 'string' || ns === '') return false
    if (this.ownedNamespaces.has(ns)) return true
    return this.store.entry(ns) !== undefined
  }

  /** 调用未被包装的官方实现（包装组分流用）。 */
  callOfficial(method, args) {
    const official = this.officialImpl.get(method)
    if (!isFn(official)) return undefined
    return official.apply(this.getSettings(), args)
  }

  /** P6: mutate(ns, ops, expectedRevision) —— ops 形如 [{ op: 'set', path: [...], value }]。 */
  async mutateBridged(ns, ops, expectedRevision) {
    try {
      return await this.mutateBridgedInner(ns, ops, expectedRevision)
    } catch (err) {
      /**
       * 2026-09-30 诊断：设置卡片把失败压成布尔（accepted = await scope.mutate(ops)），
       * 失败原因在 UI 上永远显示不出来（只显示「部署未接受这些值」）。这里把异常记进
       * stats，随 status.json 一起落盘，让服务端为什么拒绝可被外部读到。
       */
      try { this.stats.lastMutateError = `${ns}: ${describeError(err)}` } catch {}
      throw err
    }
  }

  async mutateBridgedInner(ns, ops, expectedRevision) {
    if (!this.isBridgedNamespace(ns)) return this.callOfficial('mutate', [ns, ops, expectedRevision])
    return this.editBridged(
      ns,
      (current) => {
        let next = current
        for (const op of Array.isArray(ops) ? ops : []) {
          const path = isObject(op) && Array.isArray(op.path) ? op.path : []
          if (path.length === 0) continue
          if (op.op === 'set') next = setPath(next, path, safeClone(op.value))
          else next = unsetPath(next, path)
        }
        return next
      },
      expectedRevision,
    )
  }

  /** P6: update(ns, patch, expectedRevision) —— 浅合并补丁。 */
  async updateBridged(ns, patch, expectedRevision) {
    if (!this.isBridgedNamespace(ns)) return this.callOfficial('update', [ns, patch, expectedRevision])
    return this.editBridged(
      ns,
      (current) => ({ ...(isObject(current) ? current : {}), ...(isObject(patch) ? safeClone(patch) : {}) }),
      expectedRevision,
    )
  }

  /** P6: replace(ns, section, expectedRevision) —— 清空后写回，未提到的字段回到声明默认值。 */
  async replaceBridged(ns, section, expectedRevision) {
    if (!this.isBridgedNamespace(ns)) return this.callOfficial('replace', [ns, section, expectedRevision])
    const base = this.defaults.has(ns) ? safeClone(this.defaults.get(ns)) : {}
    return this.editBridged(
      ns,
      () => ({ ...(isObject(base) ? base : {}), ...(isObject(section) ? safeClone(section) : {}) }),
      expectedRevision,
    )
  }

  /**
   * 代管命名空间的公共写路径：版本校验 → 落兼容存储 → 通知订阅者 → 落盘。
   * 返回与官方 mutate 同形态的 descriptor（2026-09-30 起；此前返回 undefined，
   * 原因见下方 return 处的说明）。
   */
  editBridged(ns, produce, expectedRevision) {
    this.stats.writes += 1
    const { value, revision } = this.mergedValue(ns)
    if (expectedRevision !== undefined && revision !== expectedRevision) {
      const error = new Error(`settings 版本冲突：ns=${ns} 期望 revision ${expectedRevision}，实际 ${revision}`)
      error.code = 'SETTINGS_CONFLICT'
      throw error
    }
    const next = produce(value)
    this.store.set(ns, next)
    this.stats.storeWrites += 1
    /**
     * 2026-09-30：通知与状态落盘是副作用，不允许它们把**已经成功的写入**判成失败。
     * 客户端的保存流程把这一层的异常压成 accepted=false，表现为「部署未接受这些值」
     * 却没有任何原因文字（而值其实已经落盘）。
     */
    try {
      this.emitChange(ns)
    } catch (err) {
      try { this.stats.lastNotifyError = `${ns}: ${describeError(err)}` } catch {}
    }
    try {
      this.writeStatus()
    } catch (err) {
      try { this.stats.lastStatusError = `${ns}: ${describeError(err)}` } catch {}
    }
    /**
     * 2026-09-30：写入完成后必须让**客户端**知道文档已更新。
     *
     * 官方 settings 写入后会 emit('settings/document-updated', ns, revision)，客户端的
     * 设置卡片据此重新 describe、刷新自己的快照（dsh-web-all 监听这个事件）。协议层的写
     * 路径走的是自己的兼容存储，此前只调了自己的 emitChange（本地订阅者），客户端**永远
     * 收不到信号** —— 于是它保存后用旧快照做读回判定（landedSet: userLayer()[field] === value），
     * 恒判「未落上」，而服务端其实早已写成功。
     */
    try {
      if (isFn(this.ctx?.emit)) this.ctx.emit('settings/document-updated', ns, this.mergedValue(ns).revision)
    } catch (err) {
      try { this.stats.lastBroadcastError = `${ns}: ${describeError(err)}` } catch {}
    }
    // 写后立刻镜像：让插件宿主半边在下次装配时拿到与设置面一致的值。
    // 失败只记日志 —— 协议层在启动关键路径上，不能因镜像写盘失败而中断设置写入。
    try {
      this.mirrorSettings()
    } catch (err) {
      this.log(`设置镜像写盘失败（ns=${ns}）：${describeError(err)}`, 'warn')
    }
    /**
     * 2026-09-30：返回与官方 mutate 同形态的 descriptor，而不是 undefined。
     *
     * 事故：写入其实已经成功落盘（stats.storeWrites +1、值进了兼容存储），但设置卡片仍报
     * 「部署未接受这些值」，且**没有**失败原因文字。原因是客户端的写路径直接读
     * `response.result.value.value` 与 `...value.revision`（dsh-web-all client.js 的
     * accept/writeBatch）；拿到 undefined 就在 accept() 里抛 TypeError，被上层 catch 成
     * 一次无 reason 的保存失败。旧注释假设「调用方随后重新 describe 取值」——那对 native
     * 表单成立，对协议层桥接的 fallback 写路径不成立。
     */
    return this.descriptorFor(ns)
  }

  /** 镜像目标 profile：显式配置 → profileDir 名 → 环境变量 → 'web'。 */
  mirrorProfile() {
    const fromDir = this.options.profileDir ? basename(this.options.profileDir) : undefined
    return this.options.profile ?? fromDir ?? process.env.DSH_PROFILE ?? 'web'
  }

  /**
   * 把兼容存储里所有代管命名空间的有效值镜像进 profile patch（幂等）。
   *
   * 只在 patch 已声明过同名 id 时才写（见 mirrorSettingsToPatch），
   * 因此那些「命名空间 != 条目 id」的项会被跳过并记进 status。
   */
  mirrorSettings() {
    const values = {}
    for (const ns of this.store.namespaces()) values[ns] = this.store.get(ns)
    const dshHome = resolveDshHome()
    const profile = this.mirrorProfile()
    // ── 2026-09-29 事故处置：镜像默认**只算不写**（dryRun） ──────────────────────
    // 事故：本函数写 cordis.patch.yml 会触发 dsh-hmr 的文件监视 → refresh() →
    //   reconcileProfilePatches(root, readProfilePatches(...)) → prepareProfilePatches
    //   把「空 root + 完整补丁链（128 条）」压成「1 条 insert / 250 行」再回灌 include，
    //   于是 boot 刚建好的组合树被重算成扁平列表，凡是靠 insert 挂载、且原本有
    //   group 归属的条目（10 个 @deepseek-ai/dsh-mcp-client、@cocofhu/skillhub …）
    //   全部变成「挂在一个无 id、无 fiber 的中间节点下」的幽灵条目 —— 表现为
    //   MCP 面板「已连接 0/9、0/1」、侧栏「插件广场」消失，且重启无法自愈
    //   （每次启动后本函数又写一次 → 又触发一次同样的重组）。
    // 判据留证：include.conf.config.patches 变成 len=1/flattened，而 readProfilePatches
    //   读磁盘是 128 条；幽灵条目的 loader.resolve(id) 失败 → 从未被创建。
    // 值的真源仍是 store.json，协议桥在启动/变更时按 store 应用；patch 里的镜像值
    //   只是「让宿主半边在下次装配时也看到一致值」的冗余副本。
    // 恢复写盘：把下面的 dryRun 去掉即可（同时必须解决 hmr 触发重组这条链，
    //   否则每次写盘都会再次打坏树）。
    const result = mirrorSettingsToPatch({
      dshHome,
      profile,
      values,
      entryMeta: collectEntryMeta({ dshHome, profile }),
      log: (message) => this.log(message, 'info'),
      dryRun: true,
    })
    this.settingsMirror = {
      at: new Date().toISOString(),
      status: result.status,
      file: result.file,
      mirrored: result.mirrored ?? [],
      skipped: result.skipped ?? [],
    }
    return result
  }

  // ── P2 实现：register ──────────────────────────────────────

  /**
   * `settings.register(namespace, schema, options)` → scope。
   *
   * 契约来自真实调用点（git-graph lib/types/index.js:103-112）：
   *   const scope = settings.register(NS, Config, { base: value })
   *   current = () => scope.get?.()
   *   scope.watch?.(() => sync())
   */
  registerNamespace(ns, schema, options = {}) {
    const namespace = typeof ns === 'string' ? ns : this.namespaceOf(ns)
    if (namespace === undefined) throw new Error('settings.register: 缺少 namespace')
    if (isObject(options) && options.base !== undefined) {
      this.defaults.set(namespace, safeClone(options.base))
    } else if (!this.defaults.has(namespace)) {
      // 旧契约：register(ns, schema) 返回的 scope，其 get() 是「已按 schema 填好默认值的对象」。
      // 多数调用点（如 dsh-better-sidebar）不传 options.base，直接读 scope.get().<字段>；
      // 若不在这里补默认值，snapshot() 会落到 source:'empty'（value undefined），
      // 消费方就抛 `Cannot read properties of undefined (reading '<字段>')`，
      // 其 fiber 随即失败 —— 失败后它再访问 ctx.settings 就会报
      // `cannot get required service "settings" in inactive context`。
      const declared = defaultsFromSchema(schema)
      if (declared !== undefined) this.defaults.set(namespace, declared)
    }
    if (isObject(schema)) this.schemas.set(namespace, schema)
    // P6-merge：登记为协议层代管 —— 包装后的 describe 会把它作为兼容 descriptor 追加输出
    this.ownedNamespaces.add(namespace)
    this.recordRegistration(namespace, 'settings.register', options, schema, undefined)
    return this.createScope(namespace, 'settings.register')
  }

  // ── P3 实现：installSection ────────────────────────────────

  /**
   * `settings.installSection(ownerCtx, namespace, schema, currentValue, options)`。
   *
   * 契约来自 30 处真实调用点，options 至少含：
   *   · setSource(source) —— 值来源变化时回调，插件据此重取配置
   *   · onChange()        —— 配置变更通知
   *
   * 旧实现负责「在设置页装一个可编辑 section」；新版设置页只渲染 volatile 字段，
   * 因此协议层保留其**数据与回调语义**，把值落到兼容存储。
   */
  installSection(ownerCtx, ns, schema, value, options = {}) {
    // 容错：个别插件把 ctx 当作第一个参数省略掉
    let namespace = typeof ns === 'string' ? ns : this.namespaceOf(ns)
    if (namespace === undefined)
      namespace = this.namespaceOf(ownerCtx) ?? (typeof ownerCtx === 'string' ? ownerCtx : undefined)
    if (namespace === undefined) throw new Error('settings.installSection: 缺少 namespace')

    if (value !== undefined) {
      // 只在存储里还没有用户值时，才把插件传入的当前值当作默认值
      if (this.store.get(namespace) === undefined && !this.official.has(namespace)) {
        this.defaults.set(namespace, safeClone(value))
      }
    }
    if (isObject(schema)) {
      this.schemas.set(namespace, schema)
    }

    if (isObject(options) && isFn(options.setSource)) {
      try {
        options.setSource(() => this.snapshot(namespace).value)
      } catch (err) {
        this.log(`installSection.setSource 失败（ns=${namespace}）：${describeError(err)}`, 'error')
      }
    }
    if (isObject(options) && isFn(options.onChange)) {
      this.subscribe(namespace, options.onChange)
    }
    // P6-merge：登记为协议层代管 —— 包装后的 describe 会把它作为兼容 descriptor 追加输出
    this.ownedNamespaces.add(namespace)
    this.recordRegistration(namespace, 'settings.installSection', options, schema, ownerCtx)

    return this.createScope(namespace, 'settings.installSection')
  }

  // ── 写入 ────────────────────────────────────────────────────

  /**
   * 写命名空间的值。
   *
   * 先试官方 update()（该条目声明过 volatile 字段时可用、且能被本体持久化），
   * 失败则落到协议层兼容存储 —— 这是第三方插件设置能真正生效的关键路径。
   */
  async write(ns, value) {
    this.stats.writes += 1
    const settings = this.getSettings()
    if (settings && isFn(settings.update)) {
      try {
        await settings.update(ns, value)
        this.stats.officialWrites += 1
        // 口径统一开启时，代管 ns 不写入 official 缓存：否则它会被下一轮 refreshOfficial 删掉，
        // 使 mergedValue 的来源在 official 与兼容存储之间来回切换、revision 跟着跳动。
        if (!(this.options.unifyBridgedRevision === true && this.isBridgedNamespace(ns))) {
          this.official.set(ns, { value: safeClone(value), revision: (this.official.get(ns)?.revision ?? 0) + 1 })
        }
        this.emitChange(ns)
        this.writeStatus()
        return { ok: true, via: 'settings' }
      } catch (err) {
        // 典型：Plugin entry "X" has no volatile fields —— 走兼容存储
        this.lastOfficialError = describeError(err)
      }
    }
    this.store.set(ns, value)
    this.stats.storeWrites += 1
    this.emitChange(ns)
    this.writeStatus()
    return { ok: true, via: 'protocol-store' }
  }

  // ── 批次 1：注册表持久化与回放（补 D4） ─────────────────────

  /**
   * 记录一次注册/装段（落 registry.json）。
   * 落盘内容刻意只含**可序列化**信息：默认值、schema JSON、来源、ownerHint。
   */
  recordRegistration(ns, via, options, schema, ownerCtx) {
    try {
      this.registry.record(ns, {
        via,
        defaults: this.defaults.has(ns) ? this.defaults.get(ns) : options?.base,
        descriptor: { schema: schemaToJson(schema) },
        ownerHint: this.ownerHintOf(ownerCtx) ?? this.ownerHintOf(options?.ctx),
      })
    } catch (err) {
      this.log(`注册关系落盘失败（ns=${ns}）：${describeError(err)}`, 'error')
    }
  }

  /** 尽力推断「哪个插件注册了这个 ns」（仅作证据，失败返回 undefined）。 */
  ownerHintOf(ownerCtx) {
    try {
      const opts = ownerCtx?.fiber?.entry?.options
      if (opts && typeof opts.name === 'string') return opts.name
      const rt = ownerCtx?.fiber?.runtime
      if (rt && typeof rt.name === 'string') return rt.name
    } catch {
      /* 推断失败不影响回放 */
    }
    return undefined
  }

  /**
   * 启动回放：把 registry.json 里的命名空间关系恢复到本代实例。
   *
   * 这是「改兼容层 → 热重载」这个动态环能否闭合的前提 —— 其他插件早已运行、
   * 不会再调用一次 register/installSection，不回放就等于把设置面丢掉。
   */
  replayRegistry() {
    const data = this.registry.load()
    const names = Object.keys(data.namespaces ?? {})
    for (const ns of names) {
      const entry = isObject(data.namespaces[ns]) ? data.namespaces[ns] : {}
      if (!this.defaults.has(ns) && entry.defaults !== undefined) this.defaults.set(ns, safeClone(entry.defaults))
      const schema = entry.descriptor?.schema
      if (isObject(schema) && Object.keys(schema).length > 0 && !this.registrySchemas.has(ns)) {
        this.registrySchemas.set(ns, schema)
      }
      this.ownedNamespaces.add(ns)
    }
    /**
     * 仅存在于兼容存储、没有注册关系记录的 ns（典型：注册它的插件已被禁用，
     * 如 `pet` 的提供者 `@linxin666/dsh-pet`）——它们同样是协议层代管的设置面，
     * 必须一并纳入，否则设置页会漏项。
     */
    const storeOnly = []
    for (const ns of this.store.namespaces()) {
      if (this.ownedNamespaces.has(ns)) continue
      this.ownedNamespaces.add(ns)
      storeOnly.push(ns)
    }
    // 自检：回放后仍未进代管集合的 ns 才算真缺口
    const known = new Set([...this.store.namespaces(), ...names])
    const missing = [...known].filter((ns) => !this.ownedNamespaces.has(ns))
    this.registryReplay = {
      at: new Date().toISOString(),
      file: this.registry.file,
      total: names.length,
      replayed: names.length,
      storeOnly,
      missing,
    }
    if (missing.length > 0) {
      this.log(`注册表回放自检未通过：${missing.length} 个 ns 未进代管集合（${missing.join(', ')}）`, 'error')
    }
    return this.registryReplay
  }

  // ── 批次 1：能力探测 / 未知断裂面 / 装配路径开关 ────────────

  /** 能力探测（方案 §5.A）：判定依据是能力有无，不是版本号。 */
  probeCapabilities() {
    const caps = probeCapabilitiesImpl(this.ctx, () => this.getSettings())
    this.capabilities = caps
    return caps
  }

  /** 落盘能力探测结果（与上一份比对即可得出「本体协议变更点」）。 */
  writeCapabilities(caps) {
    this.capabilities = caps
    return writeFileAtomic(this.capabilitiesFile, JSON.stringify(caps, null, 2))
  }

  readCapabilitiesFile() {
    try {
      // 回落读：新路径优先，缺席时读旧根（读旧基线的意义 = unknowns 差异比对不因迁移而失真）
      const file = resolveReadFile(this.rollbackPaths, 'capabilitiesFile')
      if (file === null || !existsSync(file)) return null
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      return isObject(raw) ? raw : null
    } catch {
      return null
    }
  }

  /**
   * 未知断裂面：能力面变化中**没有被任何规则覆盖**的部分（方案 §5.B）。
   * 这是「以后升级只需修兼容层」的作业入口：新本体 → 读 unknowns.json → 加一条规则。
   */
  computeUnknowns(caps, previous) {
    const unknowns = []
    if (isObject(previous)) {
      for (const [name, present] of Object.entries(previous.services ?? {})) {
        if (present === true && caps.services?.[name] !== true) unknowns.push({ kind: 'service-removed', name })
        if (present === false && caps.services?.[name] === true) unknowns.push({ kind: 'service-added', name })
      }
      for (const [name, info] of Object.entries(previous.settingsMethods ?? {})) {
        const now = caps.settingsMethods?.[name]
        if (info?.present === true && now?.present !== true) {
          unknowns.push({ kind: 'settings-method-removed', name, affectedNamespaces: this.store.namespaces() })
        }
      }
    }
    // 客户端契约缺失（2026-09-23 新增 · 交接书 §5 V15/V16）：
    // 这不是「相对上一份快照的变更」，而是与基线无关的**绝对断裂** —— 插件在
    // `dsh.client.inject` 里声明了某个客户端模块，而没有任何模块以该 id 注册。
    // 客户端 cordis 走 inject waiting 语义（等依赖就绪才 apply），故该插件的客户端半边
    // 会一直等待、永不 apply → **UI 静默消失**（不抛错，宿主 fiber 依旧全绿）。
    // 放在 unknowns 而非新字段：这是「下次升级前就该知道的作业入口」，与既有口径一致。
    const cc = caps && caps.clientContract
    if (isObject(cc) && Array.isArray(cc.missing)) {
      for (const item of cc.missing) {
        unknowns.push({
          kind: 'client-module-missing',
          name: item.name,
          packages: Array.isArray(item.packages) ? item.packages : [],
        })
      }
    }

    return {
      at: new Date().toISOString(),
      baselineAt: isObject(previous) ? (previous.at ?? null) : null,
      covered: 'lib/rules.js 中 owner=protocol-layer 的规则集合',
      unknowns,
      note:
        unknowns.length > 0
          ? '存在未命中规则的变更点：按方案 §5.B 在 lib/rules.js 新增一条规则即可适配（不改引擎、不改第三方包）'
          : '无未覆盖断裂面',
    }
  }

  writeUnknowns(report) {
    this.unknowns = report
    return writeFileAtomic(this.unknownsFile, JSON.stringify(report, null, 2))
  }

  /**
   * 装配路径开关（方案 §5.B：`config.engine = 'rules' | 'legacy'`）。
   *
   * 运行期可切换：切换后按目标路径**重新装配**。已桥接的方法不会被重复装
   * （规则 probe 探到方法已在位即判定 not-broken），因此切换是幂等且安全的。
   */
  setEngineMode(mode) {
    const next = mode === 'legacy' ? 'legacy' : 'rules'
    this.options.engine = next
    this.engineMode = next
    this.engineDegraded = false
    this.engineDegradeReason = null
    this.stats.bridgedMethods = []
    this.stats.wrappedMethods = []
    this.stats.alreadyPresentMethods = []

    if (next === 'rules') {
      try {
        this.engine = new CompatEngine(this)
        this.engine.start()
      } catch (err) {
        this.engineDegraded = true
        this.engineDegradeReason = describeError(err)
        this.engineMode = 'legacy'
        this.log(`规则引擎装配异常，已自动退回 legacy 实现：${this.engineDegradeReason}`, 'error')
        this.startLegacyPhases()
      }
    } else {
      this.engine = null
      this.startLegacyPhases()
    }
    this.writeStatus()
    return this.engineSummary()
  }

  /** 装配路径与规则结果的摘要（进 status.json 的 engine 字段）。 */
  engineSummary() {
    const base = {
      mode: this.engineMode,
      degraded: this.engineDegraded,
      degradeReason: this.engineDegradeReason,
    }
    if (!this.engine) return { ...base, rules: null, results: [], errors: [] }
    const s = this.engine.summary()
    return {
      ...base,
      since: s.since,
      at: s.at,
      rules: s.rules,
      results: s.results,
      errors: s.errors,
      unknowns: s.unknowns,
    }
  }

  // ── 批次 3：fiber 健康 / 还原点 / 回退 ─────────────────────

  /**
   * 采集全插件 fiber 健康（方案 §9.1 第 4 项的取证来源）。
   *
   * 为什么不能只看 loader entry 状态：信息文档 §3.4b 已证「entry 显示 active
   * 而 fiber 早已 FAILED」，所以必须遍历 `ctx.registry` 的 fiber 集合。
   * 全程防御式 —— 采集失败返回空集，绝不影响运行。
   */
  collectHealth() {
    const FIBER_STATE = ['pending', 'loading', 'active', 'failed', 'disposed', 'unloading']
    const fibers = []
    const seen = new Set()
    const push = (hintId, fiber) => {
      if (!fiber) return
      let id = hintId
      if (typeof id !== 'string' || id === '') {
        try {
          id =
            fiber.name ??
            fiber.entry?.options?.id ??
            fiber.entry?.options?.name ??
            fiber.runtime?.callback?.name ??
            fiber.callback?.name ??
            fiber.runtime?.name ??
            null
        } catch {
          id = null
        }
      }
      if (typeof id !== 'string' || id === '') id = `fiber-${fibers.length}`
      if (seen.has(id)) return
      seen.add(id)
      let state = fiber.state
      if (typeof state === 'number') state = FIBER_STATE[state] ?? `state:${state}`
      let error = null
      try {
        error = fiber.error ? describeError(fiber.error) : null
      } catch {
        error = 'unprintable'
      }
      fibers.push({ id, state: String(state ?? 'unknown'), error })
    }

    const sources = []
    /**
     * 口径 A（主）：loader entries → entry.fiber。
     * 实证可用：监督层 executor.js 正是用 `ctx.loader.entries()` 取 `entry.fiber.state`。
     */
    try {
      const entries = this.ctx?.loader?.entries?.()
      if (entries !== undefined && entries !== null && typeof entries[Symbol.iterator] === 'function') {
        let count = 0
        for (const entry of entries) {
          const fiber = entry?.fiber
          if (!fiber) continue
          count += 1
          push(entry?.options?.id ?? entry?.options?.name ?? null, fiber)
        }
        sources.push(`loader.entries(${count})`)
      }
    } catch {
      /* 口径 A 不可用则只靠 B */
    }
    /**
     * 口径 B（补充）：`ctx.registry.values()` → runtime.fibers（cordis lib/index.js:834 的
     * 内部分组口径）。它覆盖「非 entry 的子 fiber」，正是 §3.4b 里被 entry 状态掩盖的那部分。
     */
    try {
      const registry = this.ctx?.registry
      if (registry !== undefined && registry !== null && typeof registry.values === 'function') {
        let count = 0
        for (const runtime of registry.values()) {
          const list = runtime?.fibers
          if (Array.isArray(list) || list instanceof Set) {
            for (const fiber of list) {
              count += 1
              push(null, fiber)
            }
          }
        }
        sources.push(`registry.runtimes(${count})`)
      }
    } catch {
      /* 口径 B 不可用不影响 A */
    }

    fibers.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return {
      at: new Date().toISOString(),
      source: sources.length === 0 ? 'unavailable' : sources.join(' + '),
      total: fibers.length,
      failed: fibers.filter((row) => row.state === 'failed').length,
      fibers,
    }
  }

  /** 尽力探测本体版本（仅作还原点证据字段）。 */
  detectDshVersion() {
    const candidates = [
      process.env.DSH_VERSION,
      process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'package.json') : null,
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

  /** 建立还原点（把 fiber 健康一并写进 manifest，供 verify 第 4 项比对）。 */
  takeSnapshot(options = {}) {
    try {
      const health = options.health === undefined ? this.collectHealth() : options.health
      const manifest = takeSnapshotImpl({
        dshHome: this.rollbackPaths.dshHome,
        profileDir: this.rollbackPaths.profileDir,
        layerDir: this.rollbackPaths.layerDir,
        snapshotsDir: this.rollbackPaths.snapshotsDir,
        label: options.label,
        keep: Number(this.options.snapshotKeep) || undefined,
        health,
        dshVersion: this.detectDshVersion(),
        protocolLayerVersion: PROTOCOL_LAYER_VERSION,
      })
      this.lastSnapshot = {
        id: manifest.id,
        at: manifest.at,
        packages: manifest.packages.length,
        archived: manifest.archivedPackages.length,
        archiveFailed: manifest.archiveFailed?.length ?? 0,
      }
      this.log(
        `还原点已建立：${manifest.id}（插件 ${manifest.packages.length} · 存档 ${manifest.archivedPackages.length}` +
          ` · fiber ${health?.total ?? 0}${health?.failed ? ` (failed ${health.failed})` : ''}）`,
      )
      return manifest
    } catch (err) {
      this.log(`建立还原点失败（不影响运行）：${describeError(err)}`, 'error')
      return null
    }
  }

  /**
   * 启动后自动滚动快照（方案 §6.4-2）。
   * 延迟到插件装配完成、且与上一份保持最小间隔，避免启动期 IO 抢占与无意义重复。
   */
  maybeSnapshotOnStart() {
    if (this.options.snapshotOnStart === false) return
    const delay = Number(this.options.snapshotDelayMs)
    const timer = setTimeout(
      () => {
        this.snapshotTimer = null
        try {
          const rows = listSnapshots(this.rollbackPaths.snapshotReadDirs)
          const last = rows[0]
          const minInterval = Number(this.options.snapshotMinIntervalMs)
          if (last !== undefined && Number.isFinite(minInterval) && minInterval > 0) {
            const age = Date.now() - Date.parse(String(last.at))
            if (Number.isFinite(age) && age >= 0 && age < minInterval) {
              this.log(`启动快照跳过：最近一份还原点在 ${Math.round(age / 1000)}s 前（阈值 ${Math.round(minInterval / 1000)}s）`)
              return
            }
          }
          this.takeSnapshot({})
        } catch (err) {
          this.log(`启动快照失败（不影响运行）：${describeError(err)}`, 'error')
        }
      },
      Number.isFinite(delay) && delay >= 0 ? delay : 60000,
    )
    if (isFn(timer.unref)) timer.unref()
    this.snapshotTimer = timer
  }

  /** 列出还原点（DSH 内入口；与带外 CLI 读同一份仓库 —— 新仓库 + 旧仓库回落）。 */
  rollbackList() {
    return listSnapshots(this.rollbackPaths.snapshotReadDirs)
  }

  /** 只读差异计划。 */
  rollbackPlan(to) {
    return planRollback({ ...this.rollbackPaths, to })
  }

  /** 执行回退（强制先 plan；受控写 + 写前备份 + 原子写）。 */
  rollbackApply(to, options = {}) {
    return applyRollback({ ...this.rollbackPaths, to, yes: options.yes === true, install: options.install === true })
  }

  /** 六项全量等效比对（宿主内调用时带上当前 fiber 健康 → 第 4 项不再是 SKIP）。 */
  rollbackVerify(to, options = {}) {
    return verifyEquivalent({
      ...this.rollbackPaths,
      to,
      health: options.health === undefined ? this.collectHealth() : options.health,
    })
  }

  rollbackDoctor() {
    return rollbackDoctor(this.rollbackPaths)
  }

  // ── 运行状态落盘（供监督层/诊断读取） ──────────────────────

  writeStatus() {
    const report = this.report()
    return writeFileAtomic(this.statusFile, JSON.stringify(report, null, 2))
  }

  report() {
    return {
      name,
      version: PROTOCOL_LAYER_VERSION,
      started: this.started,
      updatedAt: new Date().toISOString(),
      store: {
        file: this.store.file,
        namespaces: this.store.namespaces(),
      },
      settings: {
        available: Boolean(this.getSettings()),
        bridgedMethods: [...this.stats.bridgedMethods],
        wrappedMethods: [...this.stats.wrappedMethods],
        alreadyPresentMethods: [...this.stats.alreadyPresentMethods],
        officialNamespaces: [...this.official.keys()],
        /** P6：协议层代管的命名空间（会作为兼容 descriptor 出现在 describe 视图中） */
        ownedNamespaces: [...this.ownedNamespaces],
        lastError: this.lastOfficialError,
      },
      settingsScope: {
        provided: Boolean(this.settingsScopeDispose),
      },
      /**
       * 设置镜像：代管 ns 的有效值 → profile patch 的 config: 块。
       * 这是「设置能真正到达插件宿主半边」的唯一通路 —— 官方写路径拒绝没有
       * .volatile() 字段的第三方 Config，值只能落兼容存储，而宿主半边只读 entry config。
       */
      settingsMirror: this.settingsMirror ?? null,
      /** 批次 1：装配路径（rules / legacy）与逐规则执行证据 */
      engine: this.engineSummary(),
      /** 批次 1：注册关系持久化与本次回放结果（热重载后 ownedNamespaces 不丢的证据） */
      registry: {
        file: this.registry.file,
        namespaces: this.registry.namespaces(),
        replay: this.registryReplay,
      },
      /**
       * 批次 4：数据文件「写路径 vs 实际读路径」。
       * write 恒为该 profile 的新路径；read 在**新路径缺席而旧根存在**时会指到旧根
       * —— 两者不同即说明当前正在回落读迁移前的数据（只读，不搬不删）。
       */
      dataFiles: {
        write: {
          store: this.store.file,
          registry: this.registry.file,
          capabilities: this.capabilitiesFile,
          status: this.statusFile,
          unknowns: this.unknownsFile,
        },
        read: {
          store: resolveReadFile(this.rollbackPaths, 'storeFile'),
          registry: resolveReadFile(this.rollbackPaths, 'registryFile'),
          capabilities: resolveReadFile(this.rollbackPaths, 'capabilitiesFile'),
          status: resolveReadFile(this.rollbackPaths, 'statusFile'),
          unknowns: resolveReadFile(this.rollbackPaths, 'unknownsFile'),
        },
      },
      /** 批次 1：能力探测（方案 §5.A）与未覆盖断裂面 */
      capabilities: {
        file: this.capabilitiesFile,
        at: this.capabilities?.at ?? null,
        services: this.capabilities?.services ?? null,
        /** 2026-09-23：客户端契约面摘要（交接书 §5 V15/V16）—— consumers 逐包明细见 capabilities.json */
        clientContract: this.capabilities?.clientContract
          ? {
              available: this.capabilities.clientContract.available ?? false,
              source: this.capabilities.clientContract.source ?? null,
              providedCount: this.capabilities.clientContract.providedCount ?? 0,
              consumerCount: this.capabilities.clientContract.consumerCount ?? 0,
              pkgRoots: this.capabilities.clientContract.pkgRoots ?? [],
              missing: this.capabilities.clientContract.missing ?? [],
              note: this.capabilities.clientContract.note ?? null,
            }
          : null,
      },
      unknowns: {
        file: this.unknownsFile,
        count: this.unknowns?.unknowns?.length ?? 0,
        items: this.unknowns?.unknowns ?? [],
      },
      /** 批次 3：全插件 fiber 健康（方案 §9.1 第 4 项的取证来源） */
      health: this.healthSnapshot,
      /** 批次 3：还原点与回退面（与带外 CLI 读同一份仓库）；批次 4：数据根按 profile 隔离 */
      rollback: {
        profile: this.rollbackPaths.profile,
        dataDir: this.rollbackPaths.dataDir,
        legacyDataDir: this.rollbackPaths.legacyDataDir,
        snapshotsDir: this.rollbackPaths.snapshotsDir,
        snapshotReadDirs: this.rollbackPaths.snapshotReadDirs,
        profileDir: this.rollbackPaths.profileDir,
        lastSnapshot: this.lastSnapshot,
        onStart: this.options.snapshotOnStart !== false,
      },
      stats: {
        scopesCreated: this.stats.scopesCreated,
        reads: this.stats.reads,
        writes: this.stats.writes,
        officialWrites: this.stats.officialWrites,
        storeWrites: this.stats.storeWrites,
        changeEvents: this.stats.changeEvents,
      },
      polls: this.polls,
      /** 最近若干次协议面调用（倒序，最新在前）—— 用于确认哪个插件真的用上了协议层 */
      activity: [...this.activity].reverse(),
    }
  }
}

// ─────────────────────────────────────────────────────────────
// P6 辅助：schema 序列化与不可变路径编辑
// ─────────────────────────────────────────────────────────────

/**
 * 把插件传入的 schema 转成官方 descriptor 的 schema 形态。
 * cordis Schema 自带 toJSON()（输出 { uid, refs }）；插件也可能直接给普通对象。
 */
function schemaToJson(schema) {
  if (!isObject(schema)) return {}
  if (isFn(schema.toJSON)) {
    try {
      const json = schema.toJSON()
      if (isObject(json)) return json
    } catch {
      /* 落到深拷贝分支 */
    }
  }
  try {
    return JSON.parse(JSON.stringify(schema))
  } catch {
    return {}
  }
}

/** 不可变设值：返回新对象/数组，不改动入参（与本体 projectForm 的纯函数风格一致）。 */
function setPath(root, path, value) {
  if (!Array.isArray(path) || path.length === 0) return value
  const [head, ...rest] = path
  if (Array.isArray(root)) {
    const copy = root.slice()
    const index = Number(head)
    copy[index] = setPath(copy[index], rest, value)
    return copy
  }
  const copy = isObject(root) ? { ...root } : {}
  copy[head] = setPath(copy[head], rest, value)
  return copy
}

/** 不可变删值：数组路径删元素（与官方 mutate 对数组索引的语义一致），对象路径删键。 */
function unsetPath(root, path) {
  if (!Array.isArray(path) || path.length === 0) return root
  const [head, ...rest] = path
  if (Array.isArray(root)) {
    const copy = root.slice()
    const index = Number(head)
    if (rest.length === 0) copy.splice(index, 1)
    else copy[index] = unsetPath(copy[index], rest)
    return copy
  }
  if (!isObject(root)) return root
  const copy = { ...root }
  if (rest.length === 0) delete copy[head]
  else copy[head] = unsetPath(copy[head], rest)
  return copy
}

// ─────────────────────────────────────────────────────────────
// 错误格式化
// ─────────────────────────────────────────────────────────────

function describeError(err) {
  if (err === undefined || err === null) return 'unknown'
  if (typeof err === 'string') return err
  if (err instanceof Error) return err.message
  try {
    return String(err)
  } catch {
    return 'unprintable'
  }
}

// ─────────────────────────────────────────────────────────────
// 插件入口
// ─────────────────────────────────────────────────────────────

/** 最近一次装配的协议层实例（同进程诊断用；不向 ctx 挂属性，避免污染宿主接口面）。 */
let lastInstance = null

/** 读取最近一次装配的协议层实例。 */
export function instance() {
  return lastInstance
}

/**
 * cordis 插件入口。
 *
 * 全程失败隔离：协议层任何一步出错都只写日志，绝不让 DSH 启动失败 ——
 * 协议层的存在意义就是「让本体照常启动」。
 */
export function apply(ctx, config = {}) {
  const layer = new ProtocolLayer(ctx, config)
  lastInstance = layer

  ctx.effect(
    () => {
      try {
        layer.start()
      } catch (err) {
        layer.log(`启动失败（已隔离，不影响 DSH）：${describeError(err)}`, 'error')
      }
      return () => {
        try {
          layer.stop()
        } catch {
          /* 卸载同样不允许抛错 */
        }
        if (lastInstance === layer) lastInstance = null
      }
    },
    'dsh-protocol-layer',
  )
}
