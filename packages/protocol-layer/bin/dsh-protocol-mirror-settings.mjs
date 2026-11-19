/**
 * dsh-protocol-mirror-settings —— 把协议层兼容存储里的代管设置物化成 profile patch 的
 * 条目 `config:` 块（设置镜像的一次性/带外入口）。
 *
 * 为什么需要带外入口：patch 在装配时读取，镜像对**下一次装配**生效。宿主内的协议层会在
 * 每次设置写入后与启动时自动镜像；本 CLI 用于「立刻物化既有值」与「改动前先看 diff」。
 *
 * 用法：
 *   node bin/dsh-protocol-mirror-settings.mjs                 # 应用（默认 profile: web）
 *   node bin/dsh-protocol-mirror-settings.mjs --dry-run       # 只打印将写入的块
 *   node bin/dsh-protocol-mirror-settings.mjs --profile web   # profile **名**（决定数据根）
 *   node bin/dsh-protocol-mirror-settings.mjs --ns remote-web-ui   # 只镜像一个命名空间
 *
 * store 读路径（批次 4 起）：<DSH_HOME>/protocol-layer/profiles/<profile>/store.json；
 * 该路径缺席而旧根 <DSH_HOME>/protocol-layer/store.json 存在时回落读旧根（只读）；
 * `--store <file>` 可整体覆盖。
 *
 * 退出码：0 成功；1 失败（patch 缺失/读失败/写失败）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  SETTINGS_MIRROR_BEGIN,
  collectEntryMeta,
  mirrorSettingsToPatch,
  declaredEntryIds,
} from '../lib/index.js'
import { resolvePaths, resolveReadFile } from '../lib/rollback.js'

const argv = process.argv.slice(2)
const hasFlag = (name) => argv.includes(`--${name}`)
const valueOf = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i !== -1 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}

const dryRun = hasFlag('dry-run')
const onlyNs = valueOf('ns', undefined)
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profile = valueOf('profile', process.env.DSH_PROFILE ?? 'web')
/**
 * 批次 4（2026-09-29）：兼容存储**按 profile 隔离**后，本 CLI 的缺省 store 读路径必须与
 * 宿主 / 回退内核走**同一套解析**（<DSH_HOME>/protocol-layer/profiles/<profile>/store.json），
 * 且在新路径缺席而旧根尚存时回落读旧根 —— 否则带外镜像会读到一个空的新路径，
 * 静默把「没有待镜像值」当成结论。`--store <file>` 仍可整体覆盖。
 */
const dataPaths = resolvePaths({ dshHome, profile })
const storeFile = valueOf('store', resolveReadFile(dataPaths, 'storeFile'))
const patchFile = join(dshHome, 'profiles', profile, 'cordis.patch.yml')

/** 读兼容存储：{ namespaces: { ns: { value, revision } } }。 */
function readStore() {
  if (!existsSync(storeFile)) return {}
  try {
    const raw = JSON.parse(readFileSync(storeFile, 'utf8'))
    const namespaces = raw && typeof raw === 'object' && raw.namespaces && typeof raw.namespaces === 'object'
      ? raw.namespaces
      : {}
    const values = {}
    for (const [ns, entry] of Object.entries(namespaces)) {
      if (onlyNs !== undefined && ns !== onlyNs) continue
      if (entry && typeof entry === 'object' && entry.value !== undefined) values[ns] = entry.value
    }
    return values
  } catch (err) {
    console.error(`读取兼容存储失败：${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}

if (!existsSync(patchFile)) {
  console.error(`找不到 profile patch：${patchFile}`)
  process.exit(1)
}

const values = readStore()
const entryMeta = collectEntryMeta({ dshHome, profile })
const declared = declaredEntryIds(readFileSync(patchFile, 'utf8'))
console.log(`profile      : ${profile}`)
console.log(`patch        : ${patchFile}`)
console.log(`store        : ${storeFile}`)
console.log(`声明过的条目  : ${declared.size} 个`)
console.log(`待镜像命名空间: ${Object.keys(values).length} 个${onlyNs === undefined ? '' : `（只限 ${onlyNs}）`}`)
console.log('')

if (dryRun) {
  const current = readFileSync(patchFile, 'utf8')
  console.log(current.includes(SETTINGS_MIRROR_BEGIN) ? '当前 patch：已有镜像块（将被整体重写）' : '当前 patch：无镜像块')
  const result = mirrorSettingsToPatch({ dshHome, profile, values, entryMeta, dryRun: true })
  console.log(`将镜像 : ${(result.mirrored ?? []).join(', ') || '（无）'}`)
  console.log(`将跳过 : ${(result.skipped ?? []).join(', ') || '（无）'}`)
  console.log(`预期状态: ${result.status}`)
  if (typeof result.preview === 'string' && result.preview !== '') {
    console.log('')
    console.log('--- 将写入的镜像块 ---')
    console.log(result.preview)
  }
  process.exit(0)
}

const result = mirrorSettingsToPatch({ dshHome, profile, values, entryMeta })
console.log(`结果状态 : ${result.status}`)
console.log(`镜像成功 : ${(result.mirrored ?? []).join(', ') || '（无）'}`)
console.log(`跳过     : ${(result.skipped ?? []).join(', ') || '（无）'}`)
if (result.error !== undefined) console.log(`错误     : ${result.error}`)
if (result.status === 'mirror-unterminated') {
  console.log('错误     : patch 中存在 SETTINGS_MIRROR_BEGIN 但缺少 END 标记，拒绝改写。')
  console.log('           继续写会按 BEGIN 位置截断其后的全部内容 —— 现场曾出现第 1663 行起')
  console.log('           约 1897 行配置（含协议层自身装配）被判为镜像块。')
  console.log('           处置：人工补齐 END 标记（# ══ /dsh-protocol-layer: settings-mirror ══）')
  console.log('           或删除 BEGIN 那一行，然后重跑本命令。')
}
process.exit(['write-failed', 'read-failed', 'mirror-unterminated'].includes(result.status) ? 1 : 0)


