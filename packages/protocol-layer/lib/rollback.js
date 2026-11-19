/**
 * dsh-protocol-layer —— 还原点引擎（批次 3）
 *
 * 一句话：**升级前建快照，出事一键回到那一刻**。
 *
 * 本文件是「回退安全网」的公共内核，三处共用同一份实现：
 *   · 协议层宿主（lib/index.js）—— 采集 fiber 健康、滚动快照
 *   · 带外 CLI（bin/dsh-protocol-rollback.mjs）—— DSH 起不来时的唯一救火入口
 *   · 监督层（dsh-local-supervisor）—— DSH 内的 local_rollback 工具
 *
 * 硬约束（与协议层一致）：
 *   · **只 import node: 内置模块**，零运行时依赖、无构建步骤；
 *   · 只做「记录 / 判定 / 事实性还原」，不做任何功能补丁；
 *   · 写入前必备份、写入必须原子（tmp + rename）、字段白名单；
 *   · 绝不写第三方包目录内文件（还原 = 整包替换或目录复制），
 *     绝不写 DSH 本体安装目录（§7.2 红线）。
 *
 * @module dsh-protocol-layer/rollback
 */

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 还原点格式版本（结构变化时递增，读取端据此判定兼容性）。 */
export const SNAPSHOT_VERSION = 1

/** 滚动快照保留份数（方案 §6.5）。 */
export const DEFAULT_KEEP = 10

/** 指纹扫描时跳过的目录名（永不进入：体积大且非运行必需）。 */
const SKIP_DIRS = new Set(['node_modules', '.git', '.cache', 'coverage', '.turbo', '.pnpm'])

/** 指纹扫描时跳过的文件名后缀（源码/类型/映射/媒体：非运行必需，且体积大）。 */
const SKIP_SUFFIX = ['.map', '.ts', '.tsx', '.md', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.zip', '.tgz', '.log']

/** 协议层包根目录（由本文件位置推导，永不硬编码绝对路径）。 */
export function protocolLayerDir() {
  const here = dirname(fileURLToPath(import.meta.url))
  return resolve(here, '..')
}

/** DSH_HOME 解析（与本体/协议层同一口径）。 */
export function resolveDshHome(explicit) {
  if (typeof explicit === 'string' && explicit !== '') return explicit
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv
  return join(homedir(), '.dsh')
}

/**
 * 数据根下的 profile 子目录段（与 `<DSH_HOME>/profiles/<name>` 同构）。
 *
 * 布局（批次 4 · 2026-09-29 起）：
 *
 *   <DSH_HOME>/protocol-layer/profiles/<profile>/store.json      ← 写 / 优先读
 *   <DSH_HOME>/protocol-layer/profiles/<profile>/status.json
 *   <DSH_HOME>/protocol-layer/profiles/<profile>/registry.json
 *   <DSH_HOME>/protocol-layer/profiles/<profile>/capabilities.json
 *   <DSH_HOME>/protocol-layer/profiles/<profile>/unknowns.json
 *   <DSH_HOME>/protocol-layer/profiles/<profile>/snapshots/      ← 新还原点仓库
 *   <DSH_HOME>/protocol-layer/profiles/<profile>/.backups/
 *
 * 旧口径（迁移前）把所有文件直接放在 `<DSH_HOME>/protocol-layer/` 根下，于是
 * web 与 desktop 两个实例轮流覆盖对方的状态（已实测确认）。旧根现在**只读**：
 * 仅当新路径不存在时回落读，永不写、永不删（见 resolveReadFile / snapshotReadDirs）。
 */
export const PROFILE_DATA_SEGMENT = 'profiles'

/**
 * profile 名解析 —— **与宿主侧 `ProtocolLayer#mirrorProfile` 同一条链**（不另造）：
 *
 *   ① `options.profile`      —— profile patch 显式传入（desktop 传 'desktop'）→ 权威
 *   ② `basename(options.profileDir)` —— desktop 传 'C:/…/profiles/desktop' → 'desktop'
 *   ③ `process.env.DSH_PROFILE`
 *   ④ `'web'` 兜底
 *
 * 兜底规则（写进代码即契约，供离线 CLI / 无 profileContext 场合遵守）：
 *   · ①②③ 全空 → 落到 `profiles/web`，即「web 单实例兼容模式」，与插件既有口径一致；
 *     此路径与其它 profile 互不可见，因此即便离线 CLI 也不会串台；
 *   · 名字里的路径分隔符 / `..` 在拼路径前被剥掉（防 `--profile ../../x` 逃逸），
 *     剥完为空同样落 'web'。
 */
export function resolveProfileName(options = {}) {
  const explicit = typeof options.profile === 'string' && options.profile.trim() !== '' ? options.profile.trim() : undefined
  const fromDir =
    typeof options.profileDir === 'string' && options.profileDir.trim() !== '' ? basename(options.profileDir.trim()) : undefined
  const fromEnv =
    typeof process.env.DSH_PROFILE === 'string' && process.env.DSH_PROFILE.trim() !== '' ? process.env.DSH_PROFILE.trim() : undefined
  const safe = String(explicit ?? fromDir ?? fromEnv ?? 'web')
    .replace(/[\\/]+/g, '-')
    .replace(/\.+/g, '-')
    .trim()
  return safe === '' ? 'web' : safe
}

/**
 * 数据文件名 → resolvePaths 字段名（回落读与写路径的**唯一映射真源**）。
 * snapshot / plan / verify 三处都据此判定「这个数据文件该读哪里、该写哪里」。
 */
export const DATA_FILE_KEYS = {
  'store.json': 'storeFile',
  'registry.json': 'registryFile',
  'capabilities.json': 'capabilitiesFile',
  'status.json': 'statusFile',
  'unknowns.json': 'unknownsFile',
}

/** 还原点仓库与数据目录（**按 profile 隔离**；旧根只读回落）。 */
export function resolvePaths(options = {}) {
  const dshHome = resolveDshHome(options.dshHome)
  const profile = resolveProfileName(options)
  /** 旧口径根目录：迁移前所有数据都在这里 —— 只读回落来源，永不作为写入目标。 */
  const legacyDataDir = join(dshHome, 'protocol-layer')
  /** 新口径数据根：显式 options.dataDir 优先，否则 <DSH_HOME>/protocol-layer/profiles/<profile>。 */
  const dataDir =
    typeof options.dataDir === 'string' && options.dataDir !== '' ? options.dataDir : join(legacyDataDir, PROFILE_DATA_SEGMENT, profile)
  const snapshotsDir =
    typeof options.snapshotsDir === 'string' && options.snapshotsDir !== '' ? options.snapshotsDir : join(dataDir, 'snapshots')
  /** 旧快照仓库（14 个还原点在这里）：只进读取顺序，**永不被 prune、永不被写**。 */
  const legacySnapshotsDir = join(legacyDataDir, 'snapshots')
  const legacy = {
    dataDir: legacyDataDir,
    snapshotsDir: legacySnapshotsDir,
    storeFile: join(legacyDataDir, 'store.json'),
    registryFile: join(legacyDataDir, 'registry.json'),
    capabilitiesFile: join(legacyDataDir, 'capabilities.json'),
    statusFile: join(legacyDataDir, 'status.json'),
    unknownsFile: join(legacyDataDir, 'unknowns.json'),
  }
  return {
    dshHome,
    profile,
    dataDir,
    /** 旧根：给诊断/报告用（只读，写路径绝不指向它）。 */
    legacyDataDir,
    legacy,
    snapshotsDir,
    legacySnapshotsDir,
    /**
     * 快照**读取**顺序：新仓库 → 旧仓库（新路径优先；同 id 以新仓库为准）。
     * 注意：写入/淘汰永远只用 snapshotsDir（新），因此旧仓库的还原点不会被滚动淘汰掉。
     */
    snapshotReadDirs: snapshotsDir === legacySnapshotsDir ? [snapshotsDir] : [snapshotsDir, legacySnapshotsDir],
    storeFile: join(dataDir, 'store.json'),
    registryFile: join(dataDir, 'registry.json'),
    capabilitiesFile: join(dataDir, 'capabilities.json'),
    statusFile: join(dataDir, 'status.json'),
    unknownsFile: join(dataDir, 'unknowns.json'),
    profileDir: options.profileDir ?? join(dshHome, 'profiles', profile),
    layerDir: options.layerDir ?? protocolLayerDir(),
    backupsDir: options.backupsDir ?? join(dataDir, '.backups'),
  }
}

/**
 * 数据文件的**回落读**路径（迁移兼容，批次 4）：
 *   新路径存在 → 新路径；否则旧路径存在 → 旧路径；两者都没有 → 返回新路径。
 *
 * 只用于**读**。所有写入一律走 `resolvePaths()` 返回的新字段（storeFile / statusFile / …），
 * 因此旧根文件既不会被覆盖，也不会被删除或搬迁（避免两个实例同时首启抢迁移）。
 */
export function resolveReadFile(paths, key) {
  const now = paths?.[key]
  if (typeof now === 'string' && now !== '' && existsSync(now)) return now
  const old = paths?.legacy?.[key]
  if (typeof old === 'string' && old !== '' && existsSync(old)) return old
  return typeof now === 'string' && now !== '' ? now : (typeof old === 'string' && old !== '' ? old : null)
}

/** 兼容存储等的回落读统一入口：按已知文件名（如 'store.json'）解析读路径。 */
export function resolveReadDataFile(paths, name) {
  const key = DATA_FILE_KEYS[name]
  if (key === undefined) return join(paths?.dataDir ?? '', name)
  return resolveReadFile(paths, key)
}

/* ───────────────────────────── 基础设施 ───────────────────────────── */

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

function readJson(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return isObject(raw) ? raw : null
  } catch {
    return null
  }
}

/** 原子写：同目录临时文件 + rename（写到一半被打断也不会留下半个文件）。 */
export function writeFileAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
  return true
}

/** 写前备份：把现有文件复制到备份目录（保留相对结构 + 时间戳）。 */
export function backupFile(file, backupsDir, tag = 'pre-apply') {
  if (!existsSync(file)) return null
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = join(backupsDir, `${tag}-${stamp}`, basename(file))
  mkdirSync(dirname(target), { recursive: true })
  cpSync(file, target)
  return target
}

/** 单文件 sha256（大文件分块读）。 */
export function sha256File(file) {
  try {
    const buf = readFileSync(file)
    return createHash('sha256').update(buf).digest('hex')
  } catch {
    return null
  }
}

/**
 * 复制一个插件包目录（用于「不可重取渠道」整包存档 / 整包还原）。
 *
 * ⚠ 关键细节：包目录自身的路径**本来就位于 `node_modules` 之下**
 * （`<profile>/node_modules/<pkg>`），所以过滤条件必须按**相对路径**判断
 * 是否进入内层 `node_modules`，不能对源路径做 includes —— 否则会把根目录
 * 一起过滤掉，结果是「存档成功但目录为空」这种最难发现的假成功。
 */
export function copyPackageTree(from, to) {
  cpSync(from, to, {
    recursive: true,
    /**
     * `dereference: true` 是必需的：`link:` 渠道的包在 profile/node_modules 下
     * 是 junction/symlink，默认复制会尝试再造一个符号链接（Windows 下直接 EPERM）。
     * 解引用后复制的是**真实文件内容** —— 这也正是「存档」要的语义。
     */
    dereference: true,
    filter: (src) => {
      if (src === from) return true
      const rel = relative(from, src)
      const segs = rel.split(/[\\/]/)
      // 内层 node_modules 不归档（依赖可重取，且会造成存档体积爆炸）
      if (segs.includes('node_modules')) return false
      // .git / .cache / coverage 等同样不归档：它们不是“包内容”，
      // 却占走单份快照的大部分体积（实测某个多功能插件的 .git pack 可达 15 MB，
      // 每份快照都全量复制一遍）。版本历史可经 git 重取，还原不需要它。
      return !segs.some((seg) => SKIP_DIRS.has(seg))
    },
  })
  return existsSync(join(to, 'package.json'))
}

/**
 * 目录指纹：**只做取证，不做通信**（方案 §5.E「插件本体零改动取证」）。
 * 任何第三方包目录的哈希集合；`verify` 阶段重算并比对即可证明包内文件是否被改动。
 */
export function fingerprintTree(dir, options = {}) {
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : 20000
  const files = []
  let bytes = 0
  let truncated = false
  const walk = (current) => {
    if (files.length >= maxFiles) {
      truncated = true
      return
    }
    let items = []
    try {
      items = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      const full = join(current, item.name)
      if (item.isDirectory()) {
        if (SKIP_DIRS.has(item.name)) continue
        walk(full)
        continue
      }
      if (!item.isFile()) continue
      const lower = item.name.toLowerCase()
      if (SKIP_SUFFIX.some((suffix) => lower.endsWith(suffix))) continue
      let size = 0
      try {
        size = statSync(full).size
      } catch {
        continue
      }
      const hash = sha256File(full)
      if (hash === null) continue
      files.push({ rel: relative(dir, full).split(sep).join('/'), sha256: hash, size })
      bytes += size
    }
  }
  walk(dir)
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return { files, count: files.length, bytes, truncated, at: new Date().toISOString() }
}

/** 两台指纹比对：返回差异明细（新增 / 消失 / 内容变化）。 */
export function diffFingerprint(before, after) {
  const map = new Map((before?.files ?? []).map((f) => [f.rel, f.sha256]))
  const changed = []
  const removed = []
  const added = []
  for (const row of after?.files ?? []) {
    const prev = map.get(row.rel)
    if (prev === undefined) added.push(row.rel)
    else if (prev !== row.sha256) changed.push(row.rel)
    map.delete(row.rel)
  }
  for (const rel of map.keys()) removed.push(rel)
  return { changed, removed, added, identical: changed.length === 0 && removed.length === 0 && added.length === 0 }
}

/* ───────────────────────────── 快照内容 ───────────────────────────── */

/** 协议层本体文件清单（唯一修复落点的可还原集合）。 */
const LAYER_FILES = ['package.json', 'cordis.patch.yml', 'README.md', 'lib/index.js', 'lib/client.js', 'lib/engine.js', 'lib/rules.js', 'bin/dsh-protocol-rollback.mjs']

/** 采集装配声明（profile package.json 的受控字段 + 补丁层文件）。 */
export function readAssembly(profileDir) {
  const pkgPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const pkg = readJson(pkgPath) ?? {}
  return {
    profileDir,
    packageJsonPath: pkgPath,
    patchPath,
    dependencies: isObject(pkg.dependencies) ? pkg.dependencies : {},
    bundles: Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [],
    patchSha256: sha256File(patchPath),
  }
}

/** 采集插件清单（deps ∪ 实盘插件目录），含渠道与可重取性判定（方案 §6.3）。 */
export function readPackageInventory(profileDir, options = {}) {
  const nm = join(profileDir, 'node_modules')
  const assembly = readAssembly(profileDir)
  const declared = new Set(Object.keys(assembly.dependencies))
  const official = (name) => name.startsWith('@deepseek-ai/')

  const readOne = (name) => {
    const dir = join(nm, name)
    const pkg = readJson(join(dir, 'package.json'))
    if (pkg === null) return null
    const spec = assembly.dependencies[name]
    const channel = typeof spec !== 'string' ? 'market-undisclosed' : spec.startsWith('link:') ? 'link' : spec.startsWith('git+') || spec.startsWith('github:') ? 'git' : spec.startsWith('file:') ? 'file' : 'npm'
    return {
      name,
      installed: pkg.version ?? '?',
      declared: spec ?? null,
      channel,
      /** 能否从原渠道重取旧版本：market 装入（无声明）与 link（源在本地）需区别对待 */
      retrievable: channel === 'npm' || channel === 'git',
      archive: channel === 'market-undisclosed',
      dir,
    }
  }

  let entries = []
  try {
    entries = readdirSync(nm, { withFileTypes: true })
  } catch {
    entries = []
  }
  /**
   * 插件判定（与批次 0 的扫描口径一致）：deps 声明、或带 `dsh` 字段、
   * 或自带 `cordis.patch.yml`、或 peer 依赖 `@deepseek-ai/*`。
   * 其余（d3 / codemirror / @types… 这类普通传递依赖）只是**依赖库**：
   * 既不存档也不指纹 —— 否则快照会为几百个无关库付出体积与时间。
   */
  const isPlugin = (name, dir) => {
    if (Object.hasOwn(assembly.dependencies, name)) return true
    const pkg = readJson(join(dir, 'package.json'))
    if (pkg === null) return false
    if (pkg.dsh && (pkg.dsh.bundle || pkg.dsh.client || pkg.dsh.profile)) return true
    if (existsSync(join(dir, 'cordis.patch.yml'))) return true
    if (isObject(pkg.peerDependencies) && Object.keys(pkg.peerDependencies).some((key) => key.startsWith('@deepseek-ai/'))) return true
    return false
  }

  const rows = []
  const libs = []
  const seen = new Set()
  const collect = (name) => {
    if (official(name) || seen.has(name)) return
    seen.add(name)
    const row = readOne(name)
    if (row === null) return
    if (!isPlugin(name, row.dir)) {
      libs.push({ name, installed: row.installed })
      return
    }
    rows.push(row)
  }
  for (const entry of entries) {
    // ⚠ Windows 上 `link:` 依赖的 junction 在 readdirSync 里是 symlink 而非 directory，
    // 只判 isDirectory() 会把全部本地 link 插件误判为「不在磁盘」。
    const isDir = entry.isDirectory() || entry.isSymbolicLink()
    if (!isDir || entry.name.startsWith('.')) continue
    if (entry.name.startsWith('@')) {
      let subs = []
      try {
        subs = readdirSync(join(nm, entry.name), { withFileTypes: true })
      } catch {
        continue
      }
      for (const sub of subs) {
        if (!(sub.isDirectory() || sub.isSymbolicLink()) || sub.name.startsWith('.')) continue
        collect(`${entry.name}/${sub.name}`)
      }
      continue
    }
    collect(entry.name)
  }
  // deps 里声明但磁盘上缺席的（例如 link 目标丢失）也要记录，否则回退会漏项
  for (const name of declared) {
    if (official(name) || seen.has(name)) continue
    const spec = assembly.dependencies[name]
    rows.push({
      name,
      installed: 'NOT-ON-DISK',
      declared: spec,
      channel: typeof spec === 'string' && spec.startsWith('link:') ? 'link' : 'npm',
      retrievable: true,
      archive: false,
      dir: join(nm, name),
    })
    seen.add(name)
  }
  rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  libs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { rows, libs, assembly, scannedAt: new Date().toISOString(), includeFingerprint: options.fingerprint !== false }
}

/* ───────────────────────────── 建立还原点 ───────────────────────────── */

/**
 * 建立还原点（方案 §6）。
 *
 * @param {{ dshHome?, profile?, profileDir?, dataDir?, snapshotsDir?, layerDir?, label?, health?, keep?, archivePackages?, fingerprintPackages? }} options
 *   `profile` / `profileDir` 决定数据根（<DSH_HOME>/protocol-layer/profiles/<profile>）；
 *   `dataDir` 为显式覆盖入口（整体接管数据根，便于手工指定）。
 * @returns manifest 对象（同时已落盘）
 */
export function snapshot(options = {}) {
  const paths = resolvePaths(options)
  const at = new Date()
  const id = options.id ?? `${at.toISOString().replace(/[:.]/g, '-')}${options.label ? `-${String(options.label).replace(/[^\w.-]+/g, '_')}` : ''}`
  const dir = join(paths.snapshotsDir, id)
  mkdirSync(dir, { recursive: true })

  const inventory = readPackageInventory(paths.profileDir)
  const assembly = inventory.assembly

  // ① 协议层本体（唯一修复落点）
  const layerFiles = []
  for (const rel of LAYER_FILES) {
    const src = join(paths.layerDir, rel)
    if (!existsSync(src)) continue
    const dst = join(dir, 'payload', 'layer', rel)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst)
    layerFiles.push({ rel, sha256: sha256File(src), size: statSync(src).size })
  }

  // ② 协议层数据（读路径走回落：新路径优先，新路径缺席时读旧根，**只读不搬**）
  const dataFiles = []
  for (const [key, name] of [['store', 'store.json'], ['registry', 'registry.json'], ['capabilities', 'capabilities.json']]) {
    const file = resolveReadDataFile(paths, name)
    if (file === null || !existsSync(file)) continue
    const dst = join(dir, 'payload', 'data', name)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(file, dst)
    dataFiles.push({ key, file: name, sha256: sha256File(file) })
  }

  // ③ 装配声明
  const assemblyCopies = []
  for (const [key, src] of [['package.json', assembly.packageJsonPath], ['cordis.patch.yml', assembly.patchPath]]) {
    if (!existsSync(src)) continue
    const dst = join(dir, 'payload', 'assembly', key)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst)
    assemblyCopies.push({ key, sha256: sha256File(src) })
  }

  // ④ 插件包内容存档（仅不可重取渠道；方案 §6.3 强制）
  const archived = []
  const archiveFailed = []
  if (options.archivePackages !== false) {
    for (const row of inventory.rows) {
      if (!row.archive || row.installed === 'NOT-ON-DISK') continue
      try {
        const ok = copyPackageTree(row.dir, join(dir, 'payload', 'packages', row.name))
        if (ok) archived.push({ name: row.name, installed: row.installed })
        else archiveFailed.push({ name: row.name, reason: '复制后未见 package.json（存档为空）' })
      } catch (error) {
        archiveFailed.push({ name: row.name, reason: error?.message ?? String(error) })
      }
    }
  }

  // ⑤ 关键包指纹（第三方包零改动取证的基准）
  const fingerprints = {}
  if (options.fingerprintPackages !== false) {
    for (const row of inventory.rows) {
      if (row.installed === 'NOT-ON-DISK') continue
      const fp = fingerprintTree(row.dir)
      fingerprints[row.name] = { count: fp.count, files: fp.files }
    }
  }

  const manifest = {
    snapshotVersion: SNAPSHOT_VERSION,
    id,
    label: options.label ?? null,
    at: at.toISOString(),
    dshVersion: options.dshVersion ?? null,
    protocolLayerVersion: options.protocolLayerVersion ?? null,
    node: process.version,
    platform: process.platform,
    profileDir: paths.profileDir,
    /** 批次 4：本还原点所属 profile 与数据根（profile 隔离后可据此判断快照归属） */
    profile: paths.profile,
    dataDir: paths.dataDir,
    layerDir: paths.layerDir,
    dshHome: paths.dshHome,
    layerFiles,
    dataFiles,
    assemblyFiles: assemblyCopies,
    assembly: {
      dependencies: assembly.dependencies,
      bundles: assembly.bundles,
      patchSha256: assembly.patchSha256,
    },
    packages: inventory.rows.map(({ name, installed, declared, channel, retrievable, archive }) => ({ name, installed, declared, channel, retrievable, archive })),
    /** 普通传递依赖（非插件）：只记数量与少量样本，不存档不指纹 */
    dependencyLibraries: {
      count: (inventory.libs ?? []).length,
      sample: (inventory.libs ?? []).slice(0, 20).map((row) => row.name),
    },
    archivedPackages: archived,
    archiveFailed,
    /** 全插件 fiber 健康（宿主侧采集；缺省回落到 status.json 里的最近一次采集 —— 同样走回落读） */
    health: options.health ?? readJson(resolveReadDataFile(paths, 'status.json'))?.health ?? null,
    fingerprints,
    rollbackHint: `node "<layerDir>/bin/dsh-protocol-rollback.mjs" apply --to ${id} --yes`,
  }
  writeFileAtomic(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  writeFileAtomic(join(dir, 'README-RESTORE.txt'), restoreReadme(manifest))

  pruneSnapshots(paths.snapshotsDir, options.keep ?? DEFAULT_KEEP, id)
  return manifest
}

/** 人读的还原说明（方案 §5.E 第三重入口：全离线也能照做）。 */
function restoreReadme(manifest) {
  return [
    `dsh-protocol-layer 还原点 ${manifest.id}`,
    `建立时间 ${manifest.at}`,
    `标签     ${manifest.label ?? '（无）'}`,
    `profile  ${manifest.profileDir}`,
    `协议层   ${manifest.layerDir}`,
    '',
    '一键回退（无需 DSH 运行）：',
    `  ${manifest.rollbackHint}`,
    '',
    '只读差异（不写任何东西）：',
    `  node "${manifest.layerDir}/bin/dsh-protocol-rollback.mjs" plan --to ${manifest.id}`,
    '',
    '六项全量等效比对：',
    `  node "${manifest.layerDir}/bin/dsh-protocol-rollback.mjs" verify --to ${manifest.id}`,
    '',
    '目录内容：',
    '  manifest.json          机器可读快照（本目录）',
    '  payload/layer/         协议层本体文件（唯一修复落点）',
    '  payload/data/          store.json / registry.json / capabilities.json',
    '  payload/assembly/      profile package.json + cordis.patch.yml',
    '  payload/packages/      不可重取渠道（市场装入）的整包存档',
    '',
    '全离线（Node 也跑不了）时的兜底：payload 下都是可直接拷回的文件树。',
  ].join('\n')
}

/** 列出还原点（新→旧）。`snapshotsDir` 可以是**目录数组**（新仓库 → 旧仓库），同 id 以先出现者为准。 */
export function listSnapshots(snapshotsDir) {
  const dirs = (Array.isArray(snapshotsDir) ? snapshotsDir : [snapshotsDir]).filter((dir) => typeof dir === 'string' && dir !== '')
  const rows = []
  const seen = new Set()
  for (const root of dirs) {
    let names = []
    try {
      names = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
    } catch {
      continue
    }
    for (const name of names) {
      const manifest = readJson(join(root, name, 'manifest.json'))
      if (manifest === null) continue
      const id = manifest.id ?? name
      // 同 id：先出现的目录优先（=> 新路径优先于旧路径）
      if (seen.has(id)) continue
      seen.add(id)
      rows.push({
        id,
        label: manifest.label ?? null,
        at: manifest.at ?? null,
        dshVersion: manifest.dshVersion ?? null,
        profile: manifest.profile ?? null,
        packages: Array.isArray(manifest.packages) ? manifest.packages.length : 0,
        archived: Array.isArray(manifest.archivedPackages) ? manifest.archivedPackages.length : 0,
        hasHealth: manifest.health !== null && manifest.health !== undefined,
        dir: join(root, name),
      })
    }
  }
  rows.sort((a, b) => String(b.at).localeCompare(String(a.at)))
  return rows
}

/**
 * 孤儿目录的宽限期：`snapshot()` 是「先 mkdir、复制完 payload 与整包存档、
 * 最后才写 manifest」，中途被打断（升级重启 / 宿主退出 / 超时）就会留下一个
 * **没有 manifest 的半成品目录**。它既无法回退（loadSnapshot 读不到 manifest），
 * 又因为 listSnapshots 对无 manifest 目录执行 `continue` 而对淘汰逻辑完全隐形，
 * 于是永久占用空间 —— 2026-09-29 实测积压 7 个共 434 MB。
 * 宽限期用于避让「此刻确实正在写入」的目录。
 */
const ORPHAN_GRACE_MS = 30 * 60 * 1000

/**
 * 滚动淘汰：保留最近 keep 份 + 永久保留被显式引用的那些 + 回收写入中断的孤儿目录。
 *
 * ⚠ 淘汰**只作用于当前 profile 的新仓库**。若调用方误传了读取目录数组
 * （`snapshotReadDirs`），只取第一个（读顺序里的新仓库）—— 旧仓库里的迁移前
 * 还原点是回退资产，绝不能被滚动淘汰掉。
 */
export function pruneSnapshots(snapshotsDir, keep, pinnedId) {
  const root = Array.isArray(snapshotsDir) ? snapshotsDir[0] : snapshotsDir
  const rows = listSnapshots(root)
  const pinned = new Set([pinnedId])
  const removed = []

  // ① 孤儿回收（必须跑在 ② 之前：这些目录不在 rows 里，② 永远看不到它们）
  const known = new Set(rows.map((row) => basename(row.dir)))
  let dirNames = []
  try {
    dirNames = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    dirNames = []
  }
  for (const name of dirNames) {
    if (known.has(name)) continue
    const dir = join(root, name)
    try {
      if (Date.now() - statSync(dir).mtimeMs < ORPHAN_GRACE_MS) continue
      rmSync(dir, { recursive: true, force: true })
      removed.push(`${name}（孤儿：无 manifest）`)
    } catch {
      /* 回收失败不影响主流程 */
    }
  }

  // ② 滚动淘汰
  rows.forEach((row, index) => {
    if (index < keep || row.label !== null || pinned.has(row.id)) return
    try {
      rmSync(row.dir, { recursive: true, force: true })
      removed.push(row.id)
    } catch {
      /* 淘汰失败不影响主流程 */
    }
  })
  return removed
}

/**
 * 读取一份还原点。`snapshotsDir` 可以是**目录数组**（新仓库 → 旧仓库），按顺序找，
 * 先命中者为准 —— 这正是「迁移前建立的 14 份旧还原点仍然可用」的实现点。
 */
export function loadSnapshot(snapshotsDir, id) {
  if (typeof id !== 'string' || id === '') return null
  // id 只允许单段目录名（快照 id 由 ISO 时间戳 + 标签清洗而来，天然不含分隔符）
  if (id === '.' || id === '..' || /[\\/]/.test(id)) return null
  const dirs = (Array.isArray(snapshotsDir) ? snapshotsDir : [snapshotsDir]).filter((dir) => typeof dir === 'string' && dir !== '')
  for (const root of dirs) {
    const manifest = readJson(join(root, id, 'manifest.json'))
    if (manifest !== null) return { dir: join(root, id), manifest }
  }
  return null
}

/** 取最新一份（doctor 用）。 */
export function latestSnapshot(snapshotsDir) {
  const rows = listSnapshots(snapshotsDir)
  return rows.length === 0 ? null : loadSnapshot(snapshotsDir, rows[0].id)
}

/* ───────────────────────────── 差异计划（只读） ───────────────────────────── */

const short = (hash) => (typeof hash === 'string' ? hash.slice(0, 12) : String(hash))

/**
 * `plan` —— **只读**差异报告：要改哪些文件、退哪些插件版本，一个字都不写。
 * 方案要求 apply 必须**强制先 plan**，此函数即那份计划。
 */
export function planRollback(options = {}) {
  const paths = resolvePaths(options)
  const id = options.to
  const snap = loadSnapshot(paths.snapshotReadDirs, id)
  if (snap === null) {
    return { ok: false, error: `找不到还原点「${id ?? '(未指定)'}」（profile=${paths.profile}，已查找：${paths.snapshotReadDirs.join(' / ')}）` }
  }
  const m = snap.manifest
  const changes = []
  const actions = []
  const blockers = []

  // ① 协议层本体文件（唯一修复落点）
  for (const row of m.layerFiles ?? []) {
    const live = join(paths.layerDir, row.rel)
    const hash = existsSync(live) ? sha256File(live) : null
    if (hash === row.sha256) continue
    changes.push({ kind: 'layer-file', target: row.rel, now: short(hash ?? 'MISSING'), want: short(row.sha256) })
    actions.push({ op: 'restore-file', from: join(snap.dir, 'payload', 'layer', row.rel), to: live, label: `协议层 ${row.rel}` })
  }
  // 协议层里新增的（快照中不存在）文件：只提示，不自动删（避免误删用户新增）
  for (const rel of LAYER_FILES) {
    if ((m.layerFiles ?? []).some((row) => row.rel === rel)) continue
    if (existsSync(join(paths.layerDir, rel))) changes.push({ kind: 'layer-file-extra', target: rel, note: '快照中不存在（不自动删除）' })
  }

  // ② 协议层数据
  //   读：新路径优先，缺席时回落旧根（**只读**）；写：一律新路径（profile 隔离后各自的数据根）。
  for (const row of m.dataFiles ?? []) {
    const live = join(paths.dataDir, row.file)
    const readFrom = resolveReadDataFile(paths, row.file)
    const hash = readFrom !== null && existsSync(readFrom) ? sha256File(readFrom) : null
    if (hash === row.sha256) continue
    changes.push({ kind: 'data-file', target: row.file, now: short(hash ?? 'MISSING'), want: short(row.sha256) })
    actions.push({ op: 'restore-file', from: join(snap.dir, 'payload', 'data', row.file), to: live, label: `数据 ${row.file}` })
  }

  // ③ 装配声明（受控写：字段白名单 + 写前备份 + 原子写）
  const nowAssembly = readAssembly(paths.profileDir)
  if (nowAssembly.patchSha256 !== m.assembly?.patchSha256) {
    const from = join(snap.dir, 'payload', 'assembly', 'cordis.patch.yml')
    if (existsSync(from)) {
      changes.push({ kind: 'assembly-patch', target: 'cordis.patch.yml', now: short(nowAssembly.patchSha256), want: short(m.assembly?.patchSha256) })
      actions.push({ op: 'restore-file', from, to: nowAssembly.patchPath, label: 'profile cordis.patch.yml' })
    } else {
      blockers.push('补丁层 cordis.patch.yml 有差异，但快照里没有副本，无法自动还原')
    }
  }
  const depDiff = diffRecords(m.assembly?.dependencies ?? {}, nowAssembly.dependencies)
  const bundleDiff = diffArrays(m.assembly?.bundles ?? [], nowAssembly.bundles)
  if (depDiff.length > 0 || bundleDiff.length > 0) {
    changes.push({ kind: 'assembly-declaration', dependencies: depDiff, bundles: bundleDiff })
    actions.push({
      op: 'write-assembly',
      path: nowAssembly.packageJsonPath,
      label: 'profile package.json（仅 dependencies / dsh.profile.bundles）',
      fields: { dependencies: m.assembly?.dependencies ?? {}, bundles: m.assembly?.bundles ?? [] },
    })
  }

  // ④ 插件版本 / 来源
  const inventory = readPackageInventory(paths.profileDir, { fingerprint: false })
  const installCommands = []
  for (const row of m.packages ?? []) {
    const now = inventory.rows.find((item) => item.name === row.name)
    if (now === undefined) {
      changes.push({ kind: 'package-missing', name: row.name, want: row.installed, channel: row.channel })
    } else if (now.installed !== row.installed) {
      changes.push({ kind: 'package-version', name: row.name, now: now.installed, want: row.installed, channel: row.channel })
    } else {
      continue
    }
    const archivedDir = join(snap.dir, 'payload', 'packages', row.name)
    if (existsSync(archivedDir)) {
      actions.push({ op: 'restore-package', from: archivedDir, to: join(paths.profileDir, 'node_modules', row.name), label: `整包还原 ${row.name}@${row.installed}` })
    } else if (row.retrievable === true) {
      installCommands.push({ name: row.name, version: row.installed, channel: row.channel, command: `npm install ${row.name}@${row.installed} --prefix "${paths.profileDir}"` })
    } else {
      blockers.push(`${row.name} 为不可重取渠道（${row.channel}）且快照无存档 —— 回退后可能取不回 ${row.installed}`)
    }
  }

  // ⑤ 第三方包文件指纹（零改动取证）
  for (const row of m.packages ?? []) {
    const fp = m.fingerprints?.[row.name]
    if (fp === undefined) continue
    const dir = join(paths.profileDir, 'node_modules', row.name)
    if (!existsSync(dir)) {
      changes.push({ kind: 'package-hash', name: row.name, note: '目录不存在（待还原）' })
      continue
    }
    const d = diffFingerprint(fp, fingerprintTree(dir))
    if (!d.identical) {
      changes.push({ kind: 'package-hash', name: row.name, changed: d.changed.length, removed: d.removed.length, added: d.added.length })
    }
  }

  return {
    ok: true,
    to: id,
    snapshotAt: m.at,
    label: m.label,
    profileDir: paths.profileDir,
    /** 批次 4：本次计划作用的 profile 与数据根（隔离后可据此核对是否动的对实例） */
    profile: paths.profile,
    dataDir: paths.dataDir,
    snapshotDir: snap.dir,
    layerDir: paths.layerDir,
    counts: {
      changes: changes.length,
      writes: actions.filter((a) => a.op !== 'install-package').length,
      installs: installCommands.length,
      blockers: blockers.length,
    },
    changes,
    actions,
    installCommands,
    blockers,
  }
}

function diffRecords(before, after) {
  const out = []
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])
  for (const key of [...keys].sort()) {
    const a = before?.[key]
    const b = after?.[key]
    if (a === b) continue
    out.push({ key, now: b ?? null, want: a ?? null })
  }
  return out
}

function diffArrays(before, after) {
  const a = new Set(before ?? [])
  const b = new Set(after ?? [])
  return {
    missing: [...a].filter((x) => !b.has(x)),
    extra: [...b].filter((x) => !a.has(x)),
  }
}

/* ───────────────────────────── 执行回退 ───────────────────────────── */

/**
 * 受控写 profile package.json：**只碰白名单字段**（dependencies / dsh.profile.bundles），
 * 其余字节原样保留（用 JSON 重新序列化会打乱格式，故按 JSON 读—改—写并保持 2 空格缩进）。
 */
export function writeAssemblyFields(pkgPath, fields, backupsDir) {
  const pkg = readJson(pkgPath)
  if (pkg === null) throw new Error(`读不到 profile package.json：${pkgPath}`)
  const backup = backupFile(pkgPath, backupsDir, 'pre-assembly-write')
  const next = { ...pkg }
  if (isObject(fields.dependencies)) next.dependencies = { ...fields.dependencies }
  if (Array.isArray(fields.bundles)) {
    next.dsh = isObject(next.dsh) ? { ...next.dsh } : {}
    next.dsh.profile = isObject(next.dsh.profile) ? { ...next.dsh.profile } : {}
    next.dsh.profile.bundles = [...fields.bundles]
  }
  writeFileAtomic(pkgPath, `${JSON.stringify(next, null, 2)}\n`)
  return { backup, fields: Object.keys(fields) }
}

/**
 * `apply` —— 执行回退。**强制先 plan**（本函数内部就会跑一次 plan）。
 *
 * 安全设计（方案 §10 风险表）：
 *   · 写前备份到 `<DSH_HOME>/protocol-layer/profiles/<profile>/.backups/pre-apply-<ts>/`
 *     （批次 4 起按 profile 隔离；恢复旧仓库（迁移前）的还原点时，审计日志也落这里）
 *   · 所有写操作走原子写
 *   · 装配声明只改白名单字段
 *   · 需要重新下载的包**默认只输出命令**，`install:true` 才真的跑 npm
 *   · 记录 apply 日志到还原点目录，便于事后审计
 */
export function applyRollback(options = {}) {
  const paths = resolvePaths(options)
  const plan = planRollback(options)
  if (plan.ok !== true) return { ok: false, error: plan.error }
  if (options.yes !== true) return { ok: false, error: 'apply 需要显式确认（yes:true / CLI --yes）；请先阅读 plan 输出' }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupsDir = join(paths.backupsDir, `pre-apply-${stamp}`)
  const applied = []
  const failed = []

  for (const action of plan.actions) {
    try {
      if (action.op === 'restore-file') {
        if (!existsSync(action.from)) throw new Error(`快照副本缺失：${action.from}`)
        const backup = backupFile(action.to, backupsDir, 'pre-apply')
        mkdirSync(dirname(action.to), { recursive: true })
        cpSync(action.from, action.to)
        applied.push({ ...action, backup })
        continue
      }
      if (action.op === 'restore-package') {
        const backup = existsSync(action.to) ? backupFile(join(action.to, 'package.json'), backupsDir, 'pre-apply-pkg') : null
        rmSync(action.to, { recursive: true, force: true })
        const ok = copyPackageTree(action.from, action.to)
        if (!ok) throw new Error(`整包还原后未见 package.json：${action.to}`)
        applied.push({ ...action, backup })
        continue
      }
      if (action.op === 'write-assembly') {
        const result = writeAssemblyFields(action.path, action.fields, paths.backupsDir)
        applied.push({ ...action, backup: result.backup })
        continue
      }
      failed.push({ ...action, error: `未知动作 ${action.op}` })
    } catch (error) {
      failed.push({ ...action, error: error?.message ?? String(error) })
    }
  }

  const installs = []
  if (options.install === true && plan.installCommands.length > 0) {
    for (const row of plan.installCommands) {
      installs.push({ ...row, executed: false, note: 'install 需由调用方执行（协议层不代跑包管理器）' })
    }
  }

  const log = {
    at: new Date().toISOString(),
    to: plan.to,
    yes: true,
    applied,
    failed,
    installPending: plan.installCommands,
    blockers: plan.blockers,
    backupsDir,
  }
  /**
   * 审计日志落点：还原点自身目录（**仅当它在当前 profile 的新仓库内**）；
   * 若该还原点位于旧仓库（迁移前的 14 份），旧仓库是只读资产 —— 日志改落到
   * 本次回退自己的备份目录，绝不往旧仓库里写文件。
   */
  const ownSnap = loadSnapshot(paths.snapshotsDir, String(plan.to))
  const logFile =
    ownSnap === null ? join(paths.backupsDir, `apply-${String(plan.to)}-${stamp}.json`) : join(ownSnap.dir, `apply-${stamp}.json`)
  try {
    writeFileAtomic(logFile, JSON.stringify(log, null, 2))
  } catch {
    /* 日志写失败不影响已完成的回退 */
  }

  return { ok: failed.length === 0, ...log, logFile }
}

/* ───────────────────────────── 六项全量等效比对 ───────────────────────────── */

/**
 * `verify` —— 方案 §9.1 的**六项全量比对**。返回逐项 PASS/FAIL/SKIP。
 *
 *   1 插件版本清单    2 装配声明    3 store.json 逐 ns 值 + revision
 *   4 全插件 fiber 健康    5 第三方包文件哈希（零改动取证）    6 capabilities.json
 */
export function verifyEquivalent(options = {}) {
  const paths = resolvePaths(options)
  const snap = loadSnapshot(paths.snapshotReadDirs, options.to)
  if (snap === null) return { ok: false, error: `找不到还原点「${options.to ?? '(未指定)'}」` }
  const m = snap.manifest
  const items = []
  const add = (n, title, judge, detail) => items.push({ n, title, status: judge, detail })

  // ① 插件版本清单
  const inventory = readPackageInventory(paths.profileDir, { fingerprint: false })
  const versionDiff = []
  for (const row of m.packages ?? []) {
    const now = inventory.rows.find((item) => item.name === row.name)
    if (now === undefined) versionDiff.push(`${row.name}: 缺失（期望 ${row.installed}）`)
    else if (now.installed !== row.installed) versionDiff.push(`${row.name}: ${now.installed} ≠ ${row.installed}`)
  }
  add(1, '插件版本清单（name / installed / source）', versionDiff.length === 0 ? 'PASS' : 'FAIL', versionDiff.slice(0, 12))

  // ② 装配声明
  const assembly = readAssembly(paths.profileDir)
  const asmDiff = []
  for (const row of diffRecords(m.assembly?.dependencies ?? {}, assembly.dependencies)) asmDiff.push(`dependencies.${row.key}: ${row.now} ≠ ${row.want}`)
  const bd = diffArrays(m.assembly?.bundles ?? [], assembly.bundles)
  for (const name of bd.missing) asmDiff.push(`bundles 缺 ${name}`)
  for (const name of bd.extra) asmDiff.push(`bundles 多 ${name}`)
  if (assembly.patchSha256 !== m.assembly?.patchSha256) asmDiff.push('cordis.patch.yml 哈希不一致')
  add(2, '装配声明（dependencies / bundles / 补丁层哈希）', asmDiff.length === 0 ? 'PASS' : 'FAIL', asmDiff.slice(0, 12))

  // ③ store.json 逐 ns 值与 revision
  const storeDiff = []
  const wantStore = readJson(join(snap.dir, 'payload', 'data', 'store.json'))
  const nowStore = readJson(resolveReadDataFile(paths, 'store.json'))
  if (wantStore === null) {
    add(3, '协议层 store.json（逐 ns 值 + revision）', 'SKIP', ['快照中无 store.json'])
  } else {
    const want = wantStore.namespaces ?? {}
    const have = nowStore?.namespaces ?? {}
    for (const ns of new Set([...Object.keys(want), ...Object.keys(have)])) {
      const a = want[ns]
      const b = have[ns]
      if (a === undefined) storeDiff.push(`${ns}: 多出（快照无）`)
      else if (b === undefined) storeDiff.push(`${ns}: 缺失`)
      else if (a.revision !== b.revision) storeDiff.push(`${ns}: revision ${b.revision} ≠ ${a.revision}`)
      else if (JSON.stringify(a.value) !== JSON.stringify(b.value)) storeDiff.push(`${ns}: 值不一致`)
    }
    add(3, '协议层 store.json（逐 ns 值 + revision）', storeDiff.length === 0 ? 'PASS' : 'FAIL', storeDiff.slice(0, 12))
  }

  // ④ 全插件 fiber 健康
  const wantHealth = m.health
  if (wantHealth === null || wantHealth === undefined || !Array.isArray(wantHealth.fibers)) {
    add(4, '全插件 fiber 健康（state / error）', 'SKIP', ['快照未含 fiber 记录（用 CLI 建立快照时无 DSH 运行时，需宿主侧 snapshot 采集）'])
  } else {
    const nowHealth = options.health ?? null
    if (nowHealth === null || !Array.isArray(nowHealth.fibers)) {
      add(4, '全插件 fiber 健康（state / error）', 'SKIP', ['当前未提供运行时 fiber 读数（verify 由宿主内调用时提供）'])
    } else {
      const healthDiff = []
      const nowMap = new Map(nowHealth.fibers.map((f) => [f.id, f]))
      for (const f of wantHealth.fibers) {
        const now = nowMap.get(f.id)
        if (now === undefined) healthDiff.push(`${f.id}: 缺失`)
        else if (now.state !== f.state) healthDiff.push(`${f.id}: state ${now.state} ≠ ${f.state}`)
        else if (String(now.error ?? '') !== String(f.error ?? '')) healthDiff.push(`${f.id}: error 不一致`)
      }
      add(4, '全插件 fiber 健康（state / error）', healthDiff.length === 0 ? 'PASS' : 'FAIL', healthDiff.slice(0, 12))
    }
  }

  // ⑤ 第三方包文件哈希（证明包内文件零改动）
  const hashDiff = []
  let fingerprinted = 0
  for (const row of m.packages ?? []) {
    const fp = m.fingerprints?.[row.name]
    if (fp === undefined) continue
    const dir = join(paths.profileDir, 'node_modules', row.name)
    if (!existsSync(dir)) {
      hashDiff.push(`${row.name}: 目录不存在`)
      continue
    }
    fingerprinted += 1
    const d = diffFingerprint(fp, fingerprintTree(dir))
    if (!d.identical) hashDiff.push(`${row.name}: 变化 ${d.changed.length} / 消失 ${d.removed.length} / 新增 ${d.added.length}`)
  }
  add(5, `第三方包文件哈希（${fingerprinted} 个包已指纹比对）`, hashDiff.length === 0 ? 'PASS' : 'FAIL', hashDiff.slice(0, 12))

  // ⑥ capabilities.json
  const wantCaps = readJson(join(snap.dir, 'payload', 'data', 'capabilities.json'))
  const nowCaps = readJson(resolveReadDataFile(paths, 'capabilities.json'))
  if (wantCaps === null) {
    add(6, 'capabilities.json（能力面）', 'SKIP', ['快照中无 capabilities.json'])
  } else {
    const capsDiff = []
    for (const [name, present] of Object.entries(wantCaps.services ?? {})) {
      const now = nowCaps?.services?.[name]
      if (now !== present) capsDiff.push(`services.${name}: ${String(now)} ≠ ${String(present)}`)
    }
    for (const [name, info] of Object.entries(wantCaps.settingsMethods ?? {})) {
      const now = nowCaps?.settingsMethods?.[name]
      if (Boolean(now?.present) !== Boolean(info?.present)) capsDiff.push(`settingsMethods.${name}: ${String(now?.present)} ≠ ${String(info?.present)}`)
    }
    add(6, 'capabilities.json（服务面 + settings 方法面）', capsDiff.length === 0 ? 'PASS' : 'FAIL', capsDiff.slice(0, 12))
  }

  const failed = items.filter((item) => item.status === 'FAIL')
  const passed = items.filter((item) => item.status === 'PASS')
  return {
    ok: failed.length === 0,
    to: planId(m),
    snapshotAt: m.at,
    items,
    summary: `${passed.length}/${items.length} PASS${failed.length ? ` · ${failed.length} FAIL` : ''}${items.some((i) => i.status === 'SKIP') ? ' · 含 SKIP' : ''}`,
  }
}

function planId(m) {
  return m?.id ?? null
}

/* ───────────────────────────── 体检 ───────────────────────────── */

/** `doctor` —— 当前状态 vs 最近一份还原点，给出健康结论（只读）。 */
export function doctor(options = {}) {
  const paths = resolvePaths(options)
  const rows = listSnapshots(paths.snapshotReadDirs)
  if (rows.length === 0) {
    return {
      ok: true,
      snapshots: 0,
      profile: paths.profile,
      dataDir: paths.dataDir,
      verdict: '尚无任何还原点 —— 建议先执行 snapshot（升级前必做）',
      lines: [`数据根 ${paths.dataDir}（profile=${paths.profile}）`, `已查找 ${paths.snapshotReadDirs.join(' / ')}`],
    }
  }
  const latest = rows[0]
  const plan = planRollback({ ...options, to: latest.id })
  const lines = [
    `数据根   ${paths.dataDir}（profile=${paths.profile}）`,
    `回落读   ${paths.legacyDataDir}（旧口径根，只读）`,
    `还原点仓库 ${paths.snapshotReadDirs.join(' → ')}`,
    `共 ${rows.length} 份 · 最近一份 ${latest.id}（${latest.at}${latest.label ? ` · 标签 ${latest.label}` : ''}）`,
    `与最近还原点的差异：${plan.ok ? `${plan.counts.changes} 项变化 / ${plan.counts.writes} 项写入 / ${plan.counts.installs} 项需安装 / ${plan.counts.blockers} 项阻断` : plan.error}`,
  ]
  if (plan.ok && plan.blockers.length > 0) for (const b of plan.blockers.slice(0, 5)) lines.push(`  ⚠ ${b}`)
  if (plan.ok && plan.counts.installs > 0) for (const row of plan.installCommands.slice(0, 5)) lines.push(`  ↻ ${row.command}`)
  const verdict = !plan.ok
    ? 'plan 失败 —— 检查还原点完整性'
    : plan.counts.blockers > 0
      ? '存在阻断项：回退可能不完整，需人工处置'
      : plan.counts.changes === 0
        ? '与最近还原点一致 —— 无需回退'
        : '与最近还原点有差异（可能来自正常升级或热重载）—— 如需回到那一刻，先 plan 再 apply'
  return {
    ok: true,
    snapshots: rows.length,
    latest: latest.id,
    profile: paths.profile,
    dataDir: paths.dataDir,
    snapshotReadDirs: paths.snapshotReadDirs,
    verdict,
    lines,
  }
}
