/**
 * dsh-local-supervisor —— E:\dsh-local 本地插件主目录的监督者（脑）。
 *
 * 只做清单管理与故障隔离，不做业务：
 *   · 巡检   —— 把「清单期望」「磁盘现实」「loader 实际装配」三者对账，产出 .state/health.json；
 *   · 准入   —— 装载前的静态门禁（路径白名单 / 包名 / 入口文件 / 版本区间），只计算不执行；
 *   · 熔断   —— 连续异常按轮次记账并升级状态，本阶段只记录、不禁用任何东西；
 *   · 工具   —— local_list / local_doctor（查询）、local_apply（经执行器重装单个条目）。
 *
 * 不做什么：不自己装载（交给 dsh-super-injector，即方案里的「手」）、不改清单、不改 profile 配置。
 *
 * 工程约束：
 *   · 零依赖 —— 只用 Node 内建模块，不 import 任何本地包。清单损坏或执行器缺席时降级为空清单
 *     继续运行，绝不连坐；
 *   · 零构建 —— 直接跑 lib/*.js；工具定义直接构造，因为 ctx.tools.register 只要求
 *     name + output{schema,render}，不需要 defineTool，也就不需要包内 junction；
 *   · 启动轻 —— 渲染层与执行桥按需 import；首次巡检排到下一 tick，装配路径不背 IO；
 *   · 不崩   —— 巡检异常就地隔离；清单不可读则降级；无变化不写盘不打印（反噪音）。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep, basename } from 'node:path'

export const name = 'dsh-local-supervisor'

/** loader：读 entry/fiber 状态；tools：注册只读工具。执行器不是依赖（缺席则降级）。 */
export const inject = ['loader', 'tools']

/**
 * 主目录默认位置。
 * Windows 沿用 E:\dsh-local；WSL / 其他平台落到 ~/dsh-local（原硬编码在 WSL 下是无效路径，
 * 只因 config.root 总有值才没暴露）。DSH_LOCAL_ROOT 可整体覆盖。
 */
const ROOT = process.env.DSH_LOCAL_ROOT ?? (process.platform === 'win32' ? 'E:\\dsh-local' : join(homedir(), 'dsh-local'))

/** cordis Fiber.state 数值 → 名称。 */
const FIBERS = ['pending', 'loading', 'active', 'failed', 'disposed', 'unloading']

/** 合法通道与形态（清单字段的取值域）。 */
const CHANNELS = ['link', 'inject', 'copy', 'none']
const KINDS = ['bundle', 'preset']

/** 从 argv[1] 反推 node_modules 根时用的分隔串。 */
const MARK = `${sep}node_modules${sep}`

/** 工具 I/O 样板：文本输出 + 无参/单参入参 schema。 */
const TEXT = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }
const NO_ARGS = { type: 'object', properties: {}, additionalProperties: false }
const ID_ARGS = { type: 'object', properties: { id: { type: 'string', description: '清单条目 id' } }, required: ['id'], additionalProperties: false }
const EXECUTOR_ARGS = { type: 'object', properties: { action: { type: 'string', description: 'status | reload | restore（缺省 status）' } }, additionalProperties: false }
const ROLLBACK_ARGS = {
  type: 'object',
  properties: {
    action: { type: 'string', description: 'snapshot | list | plan | apply | verify | doctor（缺省 doctor）' },
    to: { type: 'string', description: '还原点 id（plan / apply / verify 必填；用 action=list 查看）' },
    label: { type: 'string', description: 'snapshot 的标签（如 pre-upgrade）' },
    confirm: { type: 'boolean', description: 'apply 必须显式传 true（等同带外 CLI 的 --yes）' },
  },
  additionalProperties: false,
}

/** 读 JSON；失败返回 { __error } 而不是抛 —— 巡检不得因坏文件中断。 */
const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return { __error: error.message }
  }
}

/** 原子写：同目录临时文件 + rename；失败则清理临时文件后就地写。 */
const writeAtomic = (path, text) => {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, path)
    return true
  } catch {
    try { unlinkSync(tmp) } catch { /* 可能没建出来 */ }
    try { writeFileSync(path, text, 'utf8'); return true } catch { return false }
  }
}

/** 汇总 loader 的 entry 概览（只读；枚举失败写入 __error 而非抛出）。 */
const loaderRows = (ctx) => {
  const rows = []
  try {
    for (const entry of ctx.loader.entries()) {
      if (entry.options?.group === true) continue // group 行是分组容器，不是真实插件
      const raw = entry.options?.name
      rows.push({
        id: typeof entry.id === 'string' ? entry.id : null,
        name: typeof raw === 'string' ? raw : typeof raw?.name === 'string' ? raw.name : null,
        fiber: entry.fiber ? (FIBERS[entry.fiber.state] ?? `state:${entry.fiber.state}`) : 'no-fiber',
        off: entry.disabled === true || entry.options?.disabled === true,
      })
    }
  } catch (error) {
    rows.__error = error.message
  }
  return rows
}

/** 路径是否位于 root 之内 —— 准入的「目录白名单」，挡住 `..` 逃逸。 */
const inRoot = (root, target) => {
  const base = resolve(root)
  const full = resolve(target)
  return full === base || full.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
}

/** 取 package.json 声明的入口文件（exports["."] 优先，退回 main）。 */
const declaredEntry = (pkg) => {
  const exported = pkg?.exports?.['.']
  const value = typeof exported === 'string' ? exported : exported?.default ?? exported?.import
  return typeof value === 'string' ? value : typeof pkg?.main === 'string' ? pkg.main : null
}

/**
 * profile 目录 → profile 名（路径末段：profiles\web → web、profiles\desktop → desktop）。
 * 手动切分而非 path.basename：两种分隔符通吃，且空路径稳定返回 ''（不返回 undefined）。
 */
export const profileNameOf = (dir) => String(dir ?? '').split(/[\\/]/).filter((part) => part !== '').pop() ?? ''

// ── 版本区间判定 ──────────────────────────────────────────────────────
// 简化实现：预发布段按字符串比较（alpha.10 会排在 alpha.2 之前）。门禁默认只告警，
// 这个精度够用；若将来要真拦截，须换成完整 semver 比较。
// 无法解析的区间返回 null（= 无法判定），门禁不会把它当作通过。

const parseVer = (value) => {
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/.exec(String(value ?? '').trim())
  return m === null ? null : { n: [+m[1], +(m[2] ?? 0), +(m[3] ?? 0)], pre: m[4] ?? null }
}

const cmpVer = (a, b) => {
  for (let i = 0; i < 3; i += 1) if (a.n[i] !== b.n[i]) return a.n[i] < b.n[i] ? -1 : 1
  if (a.pre === b.pre) return 0
  if (a.pre === null) return 1 // 正式版 > 预发布版
  if (b.pre === null) return -1
  return a.pre < b.pre ? -1 : a.pre > b.pre ? 1 : 0
}

/** 判定 `>=x <y` 形式的区间；返回 true / false / null（无法判定）。 */
export const satisfiesRange = (version, range) => {
  const v = parseVer(version)
  if (v === null) return null
  let seen = 0
  for (const part of String(range ?? '').trim().split(/\s+/).filter(Boolean)) {
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(part)
    const bound = m === null ? null : parseVer(m[2])
    if (bound === null) continue
    seen += 1
    const cmp = cmpVer(v, bound)
    const op = m[1] ?? '='
    const ok = op === '>=' ? cmp >= 0 : op === '<=' ? cmp <= 0 : op === '>' ? cmp > 0 : op === '<' ? cmp < 0 : cmp === 0
    if (!ok) return false
  }
  return seen === 0 ? null : true
}

/** 当前 DSH 版本：环境变量优先，否则从 argv[1] 推出安装目录读它的 package.json。 */
const currentDshVersion = () => {
  if (process.env.DSH_VERSION !== undefined && process.env.DSH_VERSION !== '') return process.env.DSH_VERSION
  const argv1 = process.argv[1] ?? ''
  const at = argv1.lastIndexOf(MARK)
  if (at === -1) return null
  const pkg = readJson(join(argv1.slice(0, at + MARK.length - 1), '@deepseek-ai', 'dsh', 'package.json'))
  return typeof pkg.version === 'string' ? pkg.version : null
}

// ── 单条目：一次读取，同时产出巡检结论与准入结论 ────────────────────────

/**
 * 对账一个清单条目。
 * @param {object} entry 清单条目（期望状态）
 * @param {Array} ledger loaderRows() 的结果
 * @param {{root:string,dsh:string|null,node:string,enforce:boolean}} adm 准入上下文
 * @returns 该条目的观察结果（含 findings 与 admission）
 */
export function inspectEntry(entry, ledger, adm) {
  const findings = []
  const add = (level, code, message) => findings.push({ level, code, message })

  // ① 磁盘现实：源目录、package.json、包名
  const legacy = typeof entry.path === 'string' && entry.path !== ''
    ? entry.path
    : (typeof entry.legacyPath === 'string' && entry.legacyPath !== '' ? entry.legacyPath : null)
  const exists = legacy !== null && existsSync(legacy)
  let pkg = null
  let actualName = null
  if (legacy === null) {
    if (entry.state !== 'dangling') add('info', 'no-path', '清单未记录路径')
  } else if (!exists) {
    add('error', 'path-missing', `路径不存在：${legacy}`)
  } else {
    const file = join(legacy, 'package.json')
    if (!existsSync(file)) add('warn', 'no-package-json', `缺 package.json：${legacy}`)
    else {
      pkg = readJson(file)
      if (pkg.__error !== undefined) add('warn', 'package-json-unreadable', pkg.__error)
      else {
        actualName = typeof pkg.name === 'string' ? pkg.name : null
        if (actualName !== entry.name) add('warn', 'name-mismatch', `清单名 ${entry.name} ≠ 磁盘名 ${actualName}`)
      }
    }
  }

  // ② 准入门禁：只计算不执行。hard 项进 denied，版本项按 enforce 归入软/硬。
  const denied = []
  const warned = []
  const soft = adm.enforce ? denied : warned
  if (typeof entry.dir !== 'string' || entry.dir === '') denied.push('target-path')
  else if (!inRoot(adm.root, join(adm.root, entry.dir))) denied.push('root-locked')
  if (!exists) denied.push('source-exists')
  if (entry.state === 'dangling') denied.push('not-dangling')
  if (!CHANNELS.includes(entry.channel)) denied.push('channel-valid')
  if (!KINDS.includes(entry.kind)) denied.push('kind-valid')
  if (exists) {
    if (pkg === null || pkg.__error !== undefined || actualName === null) denied.push('package-json')
    else if (actualName !== entry.name) denied.push('package-name')
    else if (entry.kind === 'bundle') {
      const file = declaredEntry(pkg)
      if (file !== null && !existsSync(join(legacy, file))) denied.push('entry-file')
    }
  }
  if (typeof entry.requires?.dsh === 'string' && entry.requires.dsh !== '' && satisfiesRange(adm.dsh, entry.requires.dsh) !== true) soft.push('dsh-version')
  if (typeof entry.requires?.node === 'string' && entry.requires.node !== '' && satisfiesRange(adm.node, entry.requires.node) !== true) soft.push('node-version')
  if (entry.enabled === true && denied.length > 0) add('error', 'admission-denied', `准入拒绝：${denied.join(',')}`)
  if (entry.enabled === true && warned.length > 0) add('info', 'version-out-of-range', `版本门禁（仅告警）：${warned.join(',')}`)

  // ③ 装配对照：通道决定判据 —— link/inject 看 loader，copy 看安装目标，none 只登记。
  const hit = ledger.find((row) => row.name !== null && row.name.includes(entry.name)) ?? null
  const healthPath = typeof entry.health?.path === 'string' && entry.health.path !== '' ? entry.health.path : null
  const target = healthPath === null ? { found: false } : { found: true, path: healthPath, exists: existsSync(healthPath) }
  if (entry.enabled === true && (entry.channel === 'link' || entry.channel === 'inject')) {
    if (hit === null) add('warn', 'not-loaded', `期望启用但 loader 无对应 entry（${entry.channel}）`)
    else if (hit.off === true) add('warn', 'loaded-but-disabled', 'loader entry 处于 disabled')
    else if (hit.fiber !== 'active') add('warn', 'fiber-not-active', `fiber 状态=${hit.fiber}`)
  } else if (entry.enabled === true && entry.channel === 'copy') {
    if (target.found && target.exists !== true) add('warn', 'install-target-missing', `安装目标不存在：${healthPath}`)
  } else if (hit !== null && hit.off !== true && hit.fiber === 'active') {
    add('info', 'running-while-disabled', '清单标记未启用，但当前仍在运行（只登记期属预期）')
  }

  // ④ 条目自身状态的提示
  if (entry.state === 'dangling') add('warn', 'dangling-entry', '源目录已不存在（待清理）')
  else if (entry.state === 'retired') add('info', 'retired', '已退役（历史账目，不计入告警）')
  if (entry.channel === 'none' && entry.enabled !== true) add('info', 'idle', '已登记未装配')

  return {
    id: entry.id,
    name: entry.name,
    kind: entry.kind ?? null,
    channel: entry.channel ?? null,
    enabled: entry.enabled === true,
    state: entry.state ?? null,
    path: legacy,
    pathExists: exists,
    actualName,
    loader: hit === null ? { found: false } : { found: true, entryId: hit.id, fiberState: hit.fiber, disabled: hit.off },
    installTarget: target,
    admission: { allowed: denied.length === 0, deniedBy: denied, warnedBy: warned },
    findings,
  }
}

// ── 环境与配置面的债务检查 ────────────────────────────────────────────

/** 注入器侧的债务：registry 悬空引用、自愈日志膨胀。 */
function inspectEnv(injectorDir, logBloatBytes) {
  const findings = []
  const environment = { injectorDir, registry: null, selfHealLog: null }

  const registryFile = join(injectorDir, 'registry.json')
  if (existsSync(registryFile)) {
    const data = readJson(registryFile)
    if (Array.isArray(data)) {
      const records = data.map((row) => ({
        name: row?.name ?? null,
        dir: row?.dir ?? null,
        exists: typeof row?.dir === 'string' && existsSync(row.dir),
      }))
      environment.registry = { path: registryFile, total: records.length, records }
      for (const record of records) {
        // 登记了却已不存在的目录：正是"日志被刷爆"那类悬空引用
        if (record.exists !== true) findings.push({ level: 'warn', code: 'dangling-registry', message: `注入清单登记了不存在的目录：${record.name} → ${record.dir}` })
      }
    } else {
      environment.registry = { path: registryFile, error: data.__error ?? '结构异常' }
      findings.push({ level: 'warn', code: 'registry-unreadable', message: `注入清单不可读：${environment.registry.error}` })
    }
  }

  const logFile = join(injectorDir, 'self-heal.log')
  if (existsSync(logFile)) {
    let bytes = null
    try { bytes = statSync(logFile).size } catch { /* 忽略 */ }
    environment.selfHealLog = { path: logFile, bytes }
    if (bytes !== null && bytes > logBloatBytes) {
      findings.push({ level: 'warn', code: 'log-bloat', message: `自愈日志 ${(bytes / 1048576).toFixed(2)}MB 超过阈值 ${(logBloatBytes / 1048576).toFixed(1)}MB` })
    }
  }
  return { environment, findings }
}

/**
 * profile patch 残留检查。
 *
 * 背景：执行器 dev_uninject_plugin 会往 cordis.patch.yml 写 `disabled: true` 以阻止
 * include.refresh 把插件加回来，但 dev_inject_plugin 重装时并不清理该条目 ——
 * 于是出现「清单期望启用 + loader 正在运行 + patch 仍标 disabled」的矛盾状态，
 * 重启时可能不自装配。这里只告警，不改 patch（改配置留给人工/后续阶段）。
 */
function inspectPatch(profileDir, rows) {
  const findings = []
  if (typeof profileDir !== 'string' || profileDir === '') return findings
  const file = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(file)) return findings
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { return findings }

  // 按 `- ` 切块（split 消费了 `- `，块首即 id 行），块内出现 disabled: true 即视为禁用。
  const disabled = new Set()
  for (const block of text.split(/^-\s+/m).slice(1)) {
    if (/auto-guard/.test(block)) continue // 自动看守写的禁用不是"残留"
    const id = /^id:\s*([^\s#]+)/m.exec(block)
    if (id !== null && /^\s+disabled:\s*true\s*$/m.test(block)) disabled.add(id[1])
  }
  for (const row of rows) {
    if (row.enabled === true && disabled.has(row.id)) {
      findings.push({ level: 'warn', code: 'patch-stale-disabled', message: `${row.id} 期望启用但 profile patch 仍 disabled（重启可能不自装配）` })
    }
  }
  return findings
}

/**
 * 熔断记账：连续 N 轮存在 warn/error → quarantined（本阶段只记录不禁用）。
 * streak 达阈值后封顶 —— 否则永不稳定的计数会让报告每轮都判「有变化」并反复写盘。
 */
/**
 * 权限分级检查（清单 policy.tiers）：监管层应与普通层拉开装配位置并保持受保护，
 * 普通层不得越级。只验证、不改配置 —— 分级被破坏时告警。
 *   ① 顺序：监管层若在 bundles 中，必须排在所有普通包之前（先加载、后释放）；
 *   ② 越级：普通层不得出现在 profile patch 层（最高层，能 disable 任何 entry）；
 *   ③ 在位：监管层成员应在 loader 中可见。
 */
function inspectTiers(profileDir, manifest, ledger) {
  const findings = []
  const tiers = manifest.policy?.tiers
  if (typeof profileDir !== 'string' || profileDir === '' || tiers === undefined) return findings
  // 链式分层：root（监督者）→ executor（执行器）→ managed（被管理插件）
  const elevated = [tiers.root?.name, tiers.executor?.name].filter((name) => typeof name === 'string' && name !== '')
  const restricted = Array.isArray(tiers.managed?.local) ? tiers.managed.local : []
  const executor = typeof tiers.executor?.name === 'string' ? tiers.executor.name : ''

  const pkg = readJson(join(profileDir, 'package.json'))
  const bundles = pkg?.dsh?.profile?.bundles
  if (Array.isArray(bundles)) {
    // bundles 写的是完整包名（@scope/name），tiers 用短名 —— 精确 indexOf 会恒为 -1、
    // 检查静默失效（2026-09-20 审计发现：执行器从未被真正检查过）。
    const firstRestricted = bundles.findIndex((row) => typeof row === 'string' && restricted.some((name) => row === name || row.includes(name)))
    if (firstRestricted === -1) {
      // 「检查不生效」必须自己可见，否则与「检查通过」无法区分。
      findings.push({ level: 'info', code: 'tier-order-uncheckable', message: 'bundles 中未命中任何普通层成员 → 监管层顺序无法判定（检查未生效，不等于通过）' })
    } else {
      for (const name of elevated) {
        const at = bundles.findIndex((row) => typeof row === 'string' && (row === name || row.includes(name)))
        if (at === -1) {
          findings.push({ level: 'info', code: 'tier-order-uncheckable', entry: name, message: `${name} 未能在 bundles 中按名命中 → 其顺序无法判定（检查未生效，不等于通过）` })
          continue
        }
        if (at <= firstRestricted) continue
        findings.push({ level: 'warn', code: 'tier-order', entry: name, message: `${name} 属监管层，却排在普通包之后（bundles #${at}）` })
      }
    }
  }

  const patchFile = join(profileDir, 'cordis.patch.yml')
  if (existsSync(patchFile)) {
    let text = ''
    try {
      // 注释里提到包名不构成配置 —— 不剥离会把「注释提及」误判为「被压制」
      // （2026-09-20 审计实测：dsh-better-sidebar-patch 仅出现在注释中却被报为压制）。
      text = readFileSync(patchFile, 'utf8').split('\n').map((line) => line.replace(/(^|\s)#.*$/, '$1')).join('\n')
    } catch { /* 读不到就跳过这一项 */ }
    for (const name of restricted) {
      if (text === '' || !text.includes(name)) continue
      const block = text.split(/^-\s+/m).find((part) => part.includes(name)) ?? ''
      if (/^insert:/m.test(block)) {
        findings.push({ level: 'warn', code: 'tier-violation', entry: name, message: `${name} 属普通层，却出现在 profile patch 层的 insert 中（越级）` })
      } else if (/disabled:\s*true/.test(block)) {
        // 被 patch 层 disabled 是「压制」而非越级 —— 不是问题，但属于该被知情的事实
        findings.push({ level: 'info', code: 'tier-suppressed', entry: name, message: `${name} 在 profile patch 层被 disabled（压制，非越级）` })
      }
    }
  }

  for (const name of elevated) {
    const hit = ledger.find((row) => row.name !== null && row.name.includes(name))
    if (hit === undefined) findings.push({ level: 'info', code: 'tier-absent', entry: name, message: `监管层 ${name} 未在 loader 中（未装配？）` })
  }
  // 链式关系的关键断点：executor 缺席 = root 失去装卸能力（有 restore 兜底）
  if (executor !== '' && !ledger.some((row) => row.name !== null && row.name.includes(executor))) {
    findings.push({ level: 'warn', code: 'tier-executor-absent', entry: executor, message: `执行器 ${executor} 缺席 → root 失去装卸能力（用 local_executor { action: 'restore' } 兜底）` })
  }
  return findings
}

/**
 * 家族版本检查用的 node_modules 根：优先「运行中 profile 的那一份」，缺席才用清单声明值。
 * @param {string|undefined} declared 清单 externalFamilies[].resolveBase
 * @param {string} profileDir 当前 profile 目录（可能为 ''）
 * @returns {string} 用于读 package.json 的 node_modules 根
 */
function familyBaseFor(declared, profileDir) {
  const active = typeof profileDir === 'string' && profileDir !== '' ? join(profileDir, 'node_modules') : ''
  if (active !== '' && existsSync(active)) return active
  return typeof declared === 'string' ? declared : ''
}

/**
 * 治理覆盖面自检（4d-1 方案 b）：把「治理层只覆盖一个 profile」从隐性边界变成**可告警事实**。
 *
 * 背景：policy.profileDir 是单值，inspectPatch / inspectTiers / autoGuard 只作用于它。
 * 2026-09-20 实测：desktop 仅 1 个依赖、headless 0 个 —— 当时确实无对象可治理，故本批不引入
 * 多 profile 引擎；但边界必须可见：一旦别的 profile 出现本地装配（link: / @dsh-external /
 * 受管包名），那里的插件将处于「无人监督」状态，必须立即告警。
 *
 * 2026-09-29：profileDir 改为跟随运行中的 profile 后，「被覆盖者」不再只有一个：
 * 清单可声明 policy.profileDirs（多宿主共同治理），命中该集合的 profile 不再告警 ——
 * 它们各自有自己的 supervisor 实例（web 一份、桌面端一份）。
 */
function inspectProfileCoverage(profileDir, alsoCovered = []) {
  const findings = []
  try {
    if (typeof profileDir !== 'string' || profileDir === '') return findings
    const covered = new Set([profileNameOf(profileDir), ...alsoCovered.map(profileNameOf)].filter((value) => value !== undefined && value !== ''))
    const profilesRoot = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'profiles')
    for (const item of readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!item.isDirectory() || item.name === 'node_modules' || covered.has(item.name)) continue
      const pkg = readJson(join(profilesRoot, item.name, 'package.json'))
      const deps = pkg?.dependencies
      if (deps === null || typeof deps !== 'object') continue
      const localHits = Object.entries(deps)
        .filter(([, value]) => {
          const text = String(value ?? '')
          return text.startsWith('link:') || text.includes('@dsh-external/') || text.includes('dsh-local')
        })
        .map(([key]) => key)
      if (localHits.length > 0) {
        findings.push({
          level: 'warn',
          code: 'profile-uncovered-local',
          message: `profile「${item.name}」不在治理覆盖内（覆盖 = ${[...covered].join('、')}），却装配了本地插件：${localHits.join(', ')} —— 这些插件无人监督`,
        })
      }
    }
  } catch { /* profiles 目录不可读则跳过：自检不得影响巡检 */ }
  return findings
}
/**
 * 自动看守：**只 disable，不卸载**。
 *
 * 触发：清单期望启用 + loader 中确实存在 + fiber 非 active + 熔断 streak ≥ AUTO_GUARD_AFTER。
 * 动作：向 profile 的 cordis.patch.yml **追加**一条 `disabled: true`（幂等）。
 * 不碰：fiber / junction / registry —— 源码与链接原地保留，恢复只需删掉该条目后重启。
 * 上限：单轮最多 maxPerRound 个，避免宿主破坏性更新时被"渐进式全禁用"。
 * 标记：条目内部带 `auto-guard` 注释，inspectPatch 据此不把它误判为 patch 残留。
 *
 * 2026-09-20 审计后收紧（用户裁定「保留但改保守」）：
 *   · 阈值 2 → 3 轮（60s → 90s），降低瞬时故障（如依赖未就绪的竞态）被永久禁用的概率；
 *   · 写入前先产出 `auto-guard-pending` 告警，让「即将改配置」在日志里留痕，不再静默动手。
 */
const AUTO_GUARD_AFTER = 3

function autoGuard(profileDir, rows, items, now, maxPerRound) {
  const findings = []
  if (typeof profileDir !== 'string' || profileDir === '') return { findings, applied: [] }
  const file = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(file)) return { findings, applied: [] }

  const broken = rows.filter((row) => row.enabled === true
    && row.loader.found === true
    && row.loader.fiberState !== 'active'
    && (items[row.id]?.streak ?? 0) >= AUTO_GUARD_AFTER)
  if (broken.length === 0) return { findings, applied: [] }

  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { findings, applied: [] }
  }

  // 写入前显式告警：这是会改变宿主装配的写操作，必须先留痕再动手（审计要求）。
  for (const row of broken) {
    findings.push({ level: 'warn', code: 'auto-guard-pending', entry: row.id, message: `${row.id} 已连续 ${items[row.id]?.streak ?? 0} 轮未 active（${row.loader.fiberState}）→ 即将写入 disabled（只禁用不卸载；恢复=删除该 patch 条目并重启）` })
  }

  const applied = []
  // ── 2026-09-29 事故处置：只告警、不再写盘 ────────────────────────────────
  // 事故：本函数向 cordis.patch.yml **追加带时间戳的 auto-guard 条目**（now 每次不同
  //   → 内容必变 → 必写盘）；而 profile patch 文件被写就会触发 dsh-hmr → refresh →
  //   reconcileProfilePatches → prepareProfilePatches 把「空 root + 完整补丁链（128 条）」
  //   压成「1 条 insert / 250 行」回灌 include → boot 刚建好的组合树被重算成扁平列表，
  //   凡靠 insert 挂载且原有 group 归属的条目（10 个 @deepseek-ai/dsh-mcp-client、
  //   @cocofhu/skillhub …）全部变成「挂在无 id、无 fiber 中间节点下」的幽灵条目
  //   → MCP 面板「已连接 0/9、0/1」、侧栏「插件广场」消失，且重启无法自愈。
  //   更糟的是死循环：幽灵条目恰好满足「连续 ≥3 轮未 active」→ 本函数又写一次 → 再压平一次。
  // 处置：**保留 auto-guard-pending 告警**（上方那段，可观测性不丢），去掉写盘动作。
  //   需要人工处置时按告警内容自行编辑 patch（或恢复下面被注释的写入段）。
  // 恢复写盘的前提：先解决「写 patch → reconcile 压平树」这条链（上游 dsh-app-boot 的
  //   prepareProfilePatches 语义），否则每次写盘都会再打坏一次。
  findings.push({
    level: 'warn',
    code: 'auto-guard-write-suppressed',
    message: `检测到 ${broken.length} 个条目连续未 active，但 auto-guard 写盘已停用（写盘会触发 reconfigure 压平插件树）；请按上方告警人工处置：${broken.map((row) => row.id).slice(0, 8).join(', ')}`,
  })
  void maxPerRound
  void now
  return { findings, applied }
  /* eslint-disable no-unreachable */
  /* 原写入实现（恢复时启用）：
  for (const row of broken.slice(0, maxPerRound)) {
    if (new RegExp(`^- id:\\s*${row.id}\\s*$`, 'm').test(text)) continue // 已有条目 → 不重复写
    text = `${text.replace(/\s*$/, '')}\n\n- id: ${row.id}\n  # auto-guard ${now}｜连续 ${items[row.id]?.streak ?? 0} 轮未 active（${row.loader.fiberState}）｜恢复：删除本条目并重启，junction/registry 均未改动\n  disabled: true\n`
    applied.push(row.id)
  }
  if (applied.length === 0) return { findings, applied }

  if (!writeAtomic(file, text)) {
    findings.push({ level: 'error', code: 'auto-guard-failed', message: `自动禁用写入失败：${file}` })
    return { findings, applied: [] }
  }
  for (const id of applied) {
    findings.push({ level: 'warn', code: 'auto-disabled', entry: id, message: `${id} 连续未 active，已自动写入 disabled（只禁用不卸载；恢复=删除该 patch 条目）` })
  }
  return { findings, applied }
  */
}

function updateQuarantine(previous, rows, after, now) {
  const items = {}
  const changes = []
  for (const row of rows) {
    const prior = previous[row.id] ?? { status: 'healthy', streak: 0 }
    const bad = row.findings.find((finding) => finding.level !== 'info') ?? null
    const streak = bad === null ? 0 : Math.min((prior.streak ?? 0) + 1, after)
    const status = bad === null ? 'healthy' : streak >= after ? 'quarantined' : 'suspect'
    items[row.id] = { status, streak, lastReason: bad?.code ?? null, updatedAt: now }
    if (status !== prior.status) changes.push(`${row.id}: ${prior.status} → ${status}`)
  }
  return { items, changes }
}

// ── 工具注册 ──────────────────────────────────────────────────────────
// 三个工具共用一套样板；渲染与执行逻辑按需 import，不进启动解析路径。
// 动态 import 的路径由 mod 决定：render=纯文本渲染，executor=经执行器操作装配。

function registerTools(ctx, api, say) {
  for (const [tool, mod, fn, args, description] of [
    ['local_list', 'render', 'list', NO_ARGS, '本地插件清单：清单期望（启用/通道）vs 当前装配、准入门禁与熔断状态。'],
    ['local_doctor', 'render', 'doctor', NO_ARGS, '本地插件体检：巡检摘要、待处理问题、熔断记账、闲置条目、环境债务。'],
    ['local_apply', 'executor', 'applyEntry', ID_ARGS, '按清单重装一个本地条目（卸下→装回）。仅限 inject 通道、非 critical、准入通过者；id=条目 id。'],
    ['local_executor', 'executor', 'executor', EXECUTOR_ARGS, 'root 管辖执行器：status（在位/纤维/保护标记）· reload（重载它）· restore（它缺席时兜底恢复）。'],
    ['local_rollback', 'rollback', 'rollback', ROLLBACK_ARGS, '还原点与回退安全网：snapshot（建还原点，含 fiber 健康）· list · plan（只读差异）· apply（执行回退，需 confirm:true）· verify（六项全量等效比对）· doctor。与带外 CLI dsh-protocol-rollback.mjs 共用同一份内核。'],
  ]) {
    try {
      ctx.effect(() => ctx.tools.register({
        name: tool,
        description,
        parameters: args,
        output: TEXT,
        execute: async (toolArgs) => (await import(`./${mod}.js`))[fn](api.report(), toolArgs, ctx, api),
      }), `${name}: ${tool}`)
    } catch (error) {
      say('warn', `工具注册失败（${tool}）：${error.message}`)
    }
  }
}

// ── 插件主体 ──────────────────────────────────────────────────────────

/**
 * 当前宿主所在的 profile 目录（web 端 = profiles\web，桌面端 = profiles\desktop）。
 *
 * 2026-09-29 桌面端适配：治理层原本只认清单里写死的 `policy.profileDir`（= web），
 * 于是桌面端一旦装配同一批本地插件就落在覆盖之外。改为**跟随运行中的 profile** ——
 * 每个宿主实例治理自己那一份；清单的 profileDir 退化为兜底（离线 CLI / 早期启动）。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx 宿主上下文
 * @returns {string} profile 目录；拿不到时返回 ''（调用方据此回落到清单值）
 */
function activeProfileDir(ctx) {
  try {
    const pc = ctx?.get?.('profileContext')
    if (typeof pc?.dir === 'string' && pc.dir !== '') return pc.dir
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    if (typeof pc?.name === 'string' && pc.name !== '') return join(home, 'profiles', pc.name)
  } catch { /* profileContext 不可用：回落 */ }
  return ''
}

/**
 * 清单条目是否在当前 profile 生效 —— 清单字段 `entries[i].profiles`（2026-09-29 新增）。
 *
 * 语义：`profiles` 存在且非空时，条目**只在列出的 profile 生效**；当前 profile 不在列表内 →
 * 整条跳过（不生成 finding、不计入 summary、不更新熔断记账、不触发 auto-guard）。
 * 用途：桌面端与 web 端各自装配不同插件时（如只在某一端装配的插件），
 * 消除另一端的 `not-loaded` 误报与随之而来的误熔断。
 *
 * 退化规则：字段缺失 / 空数组 / 全是非法值 → 与旧行为完全一致（全部 profile 适用）；
 * 拿不到当前 profile（profileDir = ''，如离线 CLI）也不擅自排除 —— 宁多巡，不漏巡。
 * 比较大小写不敏感（profiles 写 "Web" 与 "web" 等价）。
 *
 * @param {object} entry 清单条目
 * @param {string} profile 当前 profile 名（如 web / desktop）
 * @returns {boolean} 该条目在本 profile 是否生效
 */
export const appliesToProfile = (entry, profile) => {
  const list = entry?.profiles
  if (!Array.isArray(list)) return true
  const names = list
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .map((value) => value.trim().toLowerCase())
  if (names.length === 0) return true
  if (typeof profile !== 'string' || profile === '') return true
  return names.includes(profile.toLowerCase())
}

/**
 * 装配：注册工具 + 首次巡检（下一 tick，不阻塞装配）+ 周期巡检。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - 需 loader / tools。
 * @param {{enabled?:boolean, root?:string, manifestPath?:string, stateDir?:string, injectorStateDir?:string,
 *          profileDir?:string, intervalMs?:number, logBloatBytes?:number, quarantineAfter?:number,
 *          enforceVersionRange?:boolean}} [config] 装配配置（覆盖层；清单 policy 是期望层）
 */
export function apply(ctx, config = {}) {
  const say = (level, text) => {
    try { ctx.logger[level](`[${name}] ${text}`) } catch { /* 日志失败不影响巡检 */ }
  }
  if (config?.enabled === false) {
    say('info', '已在配置中禁用，跳过')
    return
  }

  // 配置解析：字符串取非空值，数字取有限值并夹下限。
  const pick = (value, fallback) => (typeof value === 'string' && value !== '' ? value : fallback)
  const num = (value, fallback, min) => (Number.isFinite(value) ? Math.max(min, Math.floor(value)) : fallback)

  const root = pick(config?.root, ROOT)
  const stateDir = pick(config?.stateDir, join(root, '.state'))
  const manifestPath = pick(config?.manifestPath, join(root, 'local-plugins.json'))

  // 清单 policy 是期望层，config 是覆盖层（见本函数 JSDoc 的 config 说明）。
  // 2026-11-19 修：此前 policy.healthIntervalMs / quarantineAfter / enforceVersionRange
  // 在 lib 内零引用，代码只读 config —— 同一项配置存在两份真源，清单里的值从未生效。
  // 现改为 policy 打底、config 覆盖，policy 只读一次（清单本身在每轮 patrol 里还会再读）。
  const policy = (() => {
    const manifest = readJson(manifestPath)
    return manifest !== null && typeof manifest === 'object'
      && manifest.policy !== null && typeof manifest.policy === 'object'
      ? manifest.policy
      : {}
  })()

  const statePath = join(stateDir, 'health.json')
  const quarantinePath = join(stateDir, 'quarantine.json')
  const injectorDir = pick(config?.injectorStateDir, join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'super-injector'))
  const intervalMs = num(config?.intervalMs, num(policy.healthIntervalMs, 30000, 1000), 1000)
  const logBloatBytes = Number.isFinite(config?.logBloatBytes) ? config.logBloatBytes : 1048576
  const quarantineAfter = num(config?.quarantineAfter, num(policy.quarantineAfter, 3, 1), 1)
  const enforceVersionRange = typeof config?.enforceVersionRange === 'boolean'
    ? config.enforceVersionRange
    : policy.enforceVersionRange === true
  const adm = { root, dsh: currentDshVersion(), node: process.versions.node, enforce: enforceVersionRange }

  let lastReport = null
  let lastKey = ''

  /** 跑一轮巡检：读清单 → 逐条对账 → 环境/patch 检查 → 熔断记账 → 有变化才落盘与打印。 */
  const patrol = (reason) => {
    const startedAt = Date.now()
    const manifest = readJson(manifestPath)
    const manifestOk = manifest.__error === undefined && Array.isArray(manifest.entries)
    const globalFindings = []
    if (!manifestOk) {
      globalFindings.push({ level: 'warn', code: 'manifest-unusable', message: `清单不可读（${manifest.__error ?? '结构异常'}）→ 降级为空清单继续：${manifestPath}` })
    }

    const entries = manifestOk ? manifest.entries : []
    const ledger = loaderRows(ctx)
    if (ledger.__error !== undefined) {
      globalFindings.push({ level: 'warn', code: 'loader-unavailable', message: `loader 枚举失败：${ledger.__error}` })
    }

    // profile 目录：配置覆盖 → **当前所在 profile**（2026-09-29 起，web/桌面各治各的）
    // → 清单 policy.profileDir（兜底，供离线 CLI 与拿不到 profileContext 的场景）。
    // 注意：必须在使用它的检查之前解析（家族一致性检查在下文就要用它）。
    const profileDir = pick(config?.profileDir, pick(activeProfileDir(ctx), pick(manifest.policy?.profileDir, '')))
    const allowedProfiles = [
      manifest.policy?.profileDir,
      ...(Array.isArray(manifest.policy?.profileDirs) ? manifest.policy.profileDirs : []),
    ].filter((value) => typeof value === 'string' && value !== '')

    // 条目按 profile 过滤（2026-09-29）：entries[i].profiles 存在且非空时，条目只在列出的 profile
    // 生效。当前 profile 不在列表内 → **整条跳过**：不产出 finding、不计入 summary、不写熔断
    // 记账、不参与 auto-guard（桌面端对 web 专有插件的 not-loaded 误报即由此消除）。
    // 注意：清单级结构自检（重复 id / 外部包越界）仍用全量 entries —— 那些是清单自身的问题，
    // 与「本 profile 装不装」无关，跳过会让问题随平台而隐身。
    const profileName = profileNameOf(profileDir)
    const scoped = entries.filter((entry) => appliesToProfile(entry, profileName))
    const skippedIds = entries
      .filter((entry) => !appliesToProfile(entry, profileName))
      .map((entry) => (typeof entry?.id === 'string' && entry.id !== '' ? entry.id : '(未命名条目)'))

    // 清单自检：重复 id
    const seen = new Set()
    for (const entry of entries) {
      if (typeof entry?.id !== 'string') continue
      if (seen.has(entry.id)) globalFindings.push({ level: 'warn', code: 'duplicate-id', message: `清单存在重复 id：${entry.id}` })
      seen.add(entry.id)
    }

    // 归属自检：第三方包（dsh-market / pnpm / git 拉取）不得混进本地监督范围。
    // source=local 的补丁目标不算外部 —— dsh-super-injector 既是本地包又是补丁目标。
    const external = new Set((manifest.externalTargets?.items ?? []).filter((i) => i?.source !== 'local').map((i) => i?.pkg))
    for (const entry of entries) {
      if (external.has(entry?.name) === true) globalFindings.push({ level: 'warn', code: 'external-in-scope', message: `${entry.name} 是外部包，不应登记进 entries` })
    }

    // 家族一致性：同一发布线的附属包版本应一致（偏离往往意味着更新只做了一半）。
    for (const family of manifest.externalFamilies ?? []) {
      // resolveBase 是清单写死的那一份 node_modules（历史上只有 web）。跟随运行中的 profile 后，
      // 优先读**本 profile** 的 node_modules —— 否则桌面端会拿 web 端的包版本来判自己，跨 profile 误判。
      const base = familyBaseFor(family?.resolveBase, profileDir)
      const line = family?.line
      if (typeof base !== 'string' || typeof line !== 'string') continue
      for (const pkg of family.members ?? []) {
        const found = readJson(join(base, ...String(pkg).split('/'), 'package.json'))
        if (typeof found.version === 'string' && found.version !== line) {
          globalFindings.push({ level: 'warn', code: 'family-version-drift', message: `${pkg} ${found.version} 偏离发布线 ${line}` })
        }
      }
    }

    // 只对「本 profile 生效」的条目对账 —— 下游（patch 检查 / 熔断记账 / auto-guard）都吃 rows，
    // 因此被跳过的条目不会在任何一处留下痕迹。
    const rows = scoped.map((entry) => inspectEntry(entry ?? {}, ledger, adm))
    const { environment, findings: envFindings } = inspectEnv(injectorDir, logBloatBytes)
    const patchFindings = inspectPatch(profileDir, rows)
    const tierFindings = inspectTiers(profileDir, manifest, ledger)
    const coverageFindings = inspectProfileCoverage(profileDir, allowedProfiles)

    const now = new Date().toISOString()
    const prior = readJson(quarantinePath)
    const { items, changes } = updateQuarantine(prior.items ?? {}, rows, quarantineAfter, now)
    // 自动看守：只 disable，不卸载（保住 junction/registry，恢复只需删 patch 条目）
    const guard = autoGuard(profileDir, rows, items, now, 3)
    const allFindings = [
      ...globalFindings,
      ...rows.flatMap((row) => row.findings.map((finding) => ({ ...finding, entry: row.id }))),
      ...envFindings,
      ...patchFindings,
      ...tierFindings,
      ...coverageFindings,
      ...guard.findings,
    ]
    const counts = { error: 0, warn: 0, info: 0 }
    for (const finding of allFindings) counts[finding.level] += 1

    const report = {
      supervisor: name,
      phase: typeof manifest.phase === 'string' && manifest.phase !== '' ? manifest.phase : 'unknown',
      reason,
      checkedAt: now,
      durationMs: Date.now() - startedAt,
      intervalMs,
      root,
      manifestPath,
      manifestOk,
      profileDir,
      // 本 profile 的巡检覆盖面：跳过项必须在报告里可见，否则「规则生效」与「清单里没这条」无法区分。
      profileScope: { profile: profileName, total: entries.length, effective: scoped.length, skipped: skippedIds },
      runtime: { dshVersion: adm.dsh, nodeVersion: adm.node, enforceVersionRange, quarantineAfter },
      summary: { entries: scoped.length, skipped: skippedIds.length, external: external.size, errors: counts.error, warnings: counts.warn, infos: counts.info },
      entries: rows,
      quarantine: { path: quarantinePath, items, changes },
      environment,
      findings: allFindings,
    }
    lastReport = report

    // 差异判定用结构化键：self-heal.log 持续增长，若把原始字节数放进键里，
    // 每轮都会判「有变化」并写盘 —— 那正是被监督者的病，监督者不能自己犯。
    //
    // 2026-11-19 修：`items` 里带 `updatedAt: now`，而 now 每轮都变，等于旧代码
    // 只要清单有条目就每 30s 无条件写两个文件并打一条 warn，与本文件第 18 行的
    // 「无变化不写盘不打印」直接矛盾。差异键只取业务字段，时间戳不进键。
    const itemsKey = {}
    for (const [id, item] of Object.entries(items)) {
      itemsKey[id] = { status: item.status, streak: item.streak, lastReason: item.lastReason }
    }
    const key = JSON.stringify({
      summary: report.summary,
      scope: report.profileScope,
      rows,
      items: itemsKey,
      registry: environment.registry,
      over: environment.selfHealLog?.bytes !== null && environment.selfHealLog?.bytes > logBloatBytes,
      allFindings,
    })
    if (key === lastKey) return
    const first = lastKey === ''
    lastKey = key

    try {
      mkdirSync(stateDir, { recursive: true })
      if (!writeAtomic(statePath, `${JSON.stringify(report, null, 2)}\n`)) say('warn', `健康报告写入失败：${statePath}`)
      if (!writeAtomic(quarantinePath, `${JSON.stringify({ updatedAt: now, items }, null, 2)}\n`)) say('warn', `熔断台账写入失败：${quarantinePath}`)
    } catch (error) {
      say('warn', `状态写入异常：${error.message}`)
    }

    say(first ? 'info' : 'warn', `巡检${first ? '（首次）' : '（有变化）'}：${scoped.length} 条目${skippedIds.length > 0 ? `（另按 profiles 跳过 ${skippedIds.length}：${skippedIds.join('、')}）` : ''} · ${counts.error} 错误 / ${counts.warn} 告警 / ${counts.info} 提示 · ${report.durationMs}ms → ${statePath}`)
    for (const change of changes) say('warn', `熔断状态变化：${change}`)
    for (const finding of allFindings) {
      if (finding.level === 'info') continue
      say(finding.level === 'error' ? 'error' : 'warn', `${finding.entry !== undefined ? `${finding.entry} ` : ''}[${finding.code}] ${finding.message}`)
    }
  }

  /** 巡检异常就地隔离：定时器里逃逸的异常会掀翻整个进程，绝不允许。 */
  const safePatrol = (reason) => {
    try {
      patrol(reason)
    } catch (error) {
      say('error', `巡检异常（已隔离）：${error?.stack ?? error}`)
    }
  }

  const api = { report: () => lastReport, refresh: () => safePatrol('manual') }
  registerTools(ctx, api, say)

  ctx.effect(() => {
    // 首次巡检放下一 tick：装配路径不背 IO；工具在首轮前返回「尚未完成首次巡检」。
    const first = setTimeout(() => safePatrol('apply'), 0)
    const timer = setInterval(() => safePatrol('patrol'), intervalMs)
    first.unref?.()
    timer.unref?.()
    return () => {
      clearTimeout(first)
      clearInterval(timer)
      say('info', '只读巡检已停止')
    }
  }, `${name}: readonly-patrol`)
}
