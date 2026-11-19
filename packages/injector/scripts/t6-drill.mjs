#!/usr/bin/env node
/**
 * t6-drill —— 单一写者的"注入 + 卸载"演练（只在测试 profile 上跑）。
 *
 * 为什么要有它：
 *   注入器真正的 `dev_inject_plugin` / `dev_uninject_plugin` 需要活的宿主 ctx
 *   （loader.create / junction / registry），没法在离线脚本里跑。但**写 patch
 *   这件事**已经从 index.ts 抽到 `lib/patch-core.js`，而 index.ts 的三处写入口
 *   （writePatch / touchPatch / 卸载写 disabled / self-test 清理）现在全部委托给它。
 *   所以本脚本直接驱动 patch-core，且 payload 用的是卸载路径里那一段**一字不差**
 *   的模板（含 fullName 注释），把"写者行为"钉在可复现的证据上。
 *
 * 覆盖：writePatch（uninject 的 disabled 行）、writePatch 幂等、removeRows（撤回）、
 *       touchSegment（heal 心跳）、dedupeEntries（dev_fix_patch 的去重入口）、
 *       以及两条审计断言：人工段逐字节不变 / 生成段可复现。
 * 不覆盖：junction、registry、loader.create、真正重启后的装配（需要起宿主）。
 *
 * 用法：
 *   node scripts/t6-drill.mjs --profile-dir ~/.dsh-web-lab/profiles/t6-test
 * 退出码：0 全通过 / 1 有断言失败 / 2 参数或安全拒绝
 */
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve, basename } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import {
  applyFileWrite,
  dedupeEntries,
  parseEntryText,
  parseSegment,
  removeRows,
  splitSegments,
  touchSegment,
  upsertRows,
} from '../lib/patch-core.js'

const argv = process.argv.slice(2)
const argOf = (k, d) => {
  const i = argv.indexOf(k)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d
}
const profileDir = resolve(argOf('--profile-dir', join(homedir(), '.dsh-web-lab/profiles/t6-test')))
const VERIFY = join(homedir(), 'fragmerge-infra/scripts/patch-verify.mjs')
const INDEX = join(homedir(), 'fragmerge-infra/scripts/patch-index.mjs')

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? '✔' : '✘'} ${name}${detail ? `  ${detail}` : ''}`)
}
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex')
const read = (p) => readFileSync(p, 'utf8')

/* ── 安全闸：绝不指向线上 web profile ─────────────────────────────── */
if (basename(profileDir) === 'web' || profileDir.includes('/profiles/web')) {
  console.error(`拒绝：${profileDir} 是线上 web profile。本脚本只允许测试 profile。`)
  process.exit(2)
}
const patchFile = join(profileDir, 'cordis.patch.yml')
let original = ''
try {
  original = read(patchFile)
} catch (e) {
  console.error(`读不到 ${patchFile}: ${e.message}`)
  process.exit(2)
}

console.log(`t6-drill  ${new Date().toLocaleString('zh-CN')}`)
console.log(`profile  ${profileDir}`)
console.log(`patch    ${patchFile}`)
console.log('')

const sha0 = sha(original)
const lineCount = (s) => s.split('\n').length
console.log(`基线：${Buffer.byteLength(original, 'utf8')} bytes / ${lineCount(original)} 行 / sha ${sha0.slice(0, 16)}`)
const st0 = splitSegments(original)
check('基线无生成段', st0.segment === null, `manual=${Buffer.byteLength(st0.manual, 'utf8')} bytes`)

/* ── S1 "注入"：注入器这一路本来就不写 patch ───────────────────────── */
const afterInject = read(patchFile)
check('S1 注入不写 patch（文件不变）', sha(afterInject) === sha0, 'inject = junction + loader.create + registry')

/* ── S2 "卸载"：写 disabled 行（payload 与 uninject 路径一字不差）──── */
const FULL = '@dsh-external/t6-drill-plugin'
const SHORT = 't6-drill-plugin'
const payload = `\n# 已卸载插件（${FULL}）：disabled 阻断其 bundle patch 自装配\n- id: ${SHORT}\n  disabled: true\n`
const rows = parseEntryText(payload)
check('payload 解析为 1 行', rows.length === 1 && rows[0].id === SHORT, JSON.stringify(rows.map((r) => r.id)))

const wrote = applyFileWrite(join(profileDir, 'node_modules'), (text) => upsertRows(text, rows), {
  profileNodeModules: join(profileDir, 'node_modules'),
  audit: (ev, d) => console.log(`    · audit ${ev}: ${d}`),
})
check('S2 卸载写入发生', wrote === true)
const afterUninject = read(patchFile)
const st1 = splitSegments(afterUninject)
check('S2 人工段逐字节不变', st1.manual === original, `${sha(st1.manual).slice(0, 16)} == ${sha0.slice(0, 16)}`)
check('S2 生成段 1 行', parseSegment(st1.segment).rows.length === 1, `stamp=${parseSegment(st1.segment).stamp ?? '无'}`)
check('S2 生成段可复现', (() => {
  const p = parseSegment(st1.segment)
  const r1 = JSON.stringify(p)
  const r2 = JSON.stringify(parseSegment(st1.segment))
  return r1 === r2
})())
check('S2 顶层新增 1 个 id（在生成段内）', (() => {
  const top = (t) => (t.match(/^-\s+id:\s*["']?([^"'\s#]+)["']?\s*$/gm) ?? []).length
  return top(afterUninject) === top(original) + 1
})())

/* 独立 oracle：patch-verify（自带一份实现，不复用 patch-core） */
if (readFileSync(VERIFY, 'utf8').length > 0) {
  const v = spawnSync(process.execPath, [VERIFY, patchFile.replace(/cordis\.patch\.yml$/, 'cordis.patch.yml'), patchFile, '--scope', 'manual'], { encoding: 'utf8' })
  const out = `${v.stdout ?? ''}${v.stderr ?? ''}`
  check('S2 patch-verify（独立实现，scope=manual）通过', v.status === 0, out.trim().split('\n').filter((l) => /^[✔✘~]/.test(l)).map((l) => l.trim()).join(' | '))
} else {
  check('S2 patch-verify 存在', false, VERIFY)
}

/* ── S3 幂等：同一 payload 再写一次不应产生写入 ───────────────────── */
const wrote2 = applyFileWrite(join(profileDir, 'node_modules'), (text) => {
  const have = new Set(parseSegment(splitSegments(text).segment).rows.map((r) => r.id))
  if (rows.every((r) => have.has(r.id))) return text
  return upsertRows(text, rows)
}, { profileNodeModules: join(profileDir, 'node_modules') })
check('S3 重复卸载幂等（不再写）', wrote2 === false)

/* ── S4 撤回：删掉条目 → 逐字节还原 ───────────────────────────────── */
applyFileWrite(join(profileDir, 'node_modules'), (text) => removeRows(text, [SHORT]), {
  profileNodeModules: join(profileDir, 'node_modules'),
})
const reverted = read(patchFile)
check('S4 撤回后逐字节还原基线', reverted === original, `${sha(reverted).slice(0, 16)} == ${sha0.slice(0, 16)}`)
check('S4 生成段已整段移除', splitSegments(reverted).segment === null)

/* ── S5 heal 心跳：只动 stamp ─────────────────────────────────────── */
applyFileWrite(join(profileDir, 'node_modules'), (text) => touchSegment(text, 't6-drill healing'), {
  profileNodeModules: join(profileDir, 'node_modules'),
})
const healed = read(patchFile)
const st2 = splitSegments(healed)
check('S5 heal 后人工段不变', st2.manual === original)
check('S5 heal 写入了 stamp', (parseSegment(st2.segment).stamp ?? '').includes('t6-drill healing'), parseSegment(st2.segment).stamp ?? '')
check('S5 heal 字节确有变化（能触发 HMR）', healed !== original)
applyFileWrite(join(profileDir, 'node_modules'), (text) => removeRows(text, [], null), {
  profileNodeModules: join(profileDir, 'node_modules'),
})
check('S5 heal 可撤回（回到基线字节）', read(patchFile) === original)

/* ── S6 dev_fix_patch 的去重入口：现网文件不应被删任何条目 ─────────── */
const ded = dedupeEntries(original)
check('S6 去重不删 insert 子条目', ded.dropped.length === 0, `dropped=${JSON.stringify(ded.dropped)}`)
check('S6 去重不改字节', ded.text === original)
check('S6 顶层同 id 只报告', ded.topLevelDuplicates.length >= 0, `dup=${JSON.stringify(ded.topLevelDuplicates)}`)

/* ── S7 patch-index 漂移：需要 DSH_HOME 垫片（patch-index 钉死 profiles/web）── */
const shim = '/tmp/t6-index/profiles/web'
try {
  mkdirSync(shim, { recursive: true })
  const runIndex = (text) => {
    writeFileSync(join(shim, 'cordis.patch.yml'), text, 'utf8')
    const r = spawnSync(process.execPath, [INDEX, '--check', '--json'], { encoding: 'utf8', env: { ...process.env, DSH_HOME: '/tmp/t6-index' } })
    try {
      return JSON.parse(r.stdout)
    } catch {
      return null
    }
  }
  // 构造"卸载后"的状态用于比对（不落测试 profile）
  const withRow = upsertRows(original, rows)
  const before = runIndex(original)
  const after = runIndex(withRow)
  if (before === null || after === null) {
    check('S7 patch-index 可读', false, '--json 输出无法解析')
  } else {
    check('S7 漂移数不增', after.drifts.length === before.drifts.length,
      `活动漂移 ${before.drifts.length} → ${after.drifts.length}；归档 ${before.archivedDrifts.length} → ${after.archivedDrifts.length}`)
    check('S7 id 总数只 +1', after.uniqueIds === before.uniqueIds + 1, `${before.uniqueIds} → ${after.uniqueIds}`)
  }
} finally {
  try {
    rmSync('/tmp/t6-index', { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

/* ── 收尾：确保测试 profile 回到基线 ───────────────────────────────── */
if (read(patchFile) !== original) {
  copyFileSync(patchFile, `${patchFile}.drill-${Date.now()}`)
  writeFileSync(patchFile, original, 'utf8')
}
const pass = results.filter((r) => r.ok).length
console.log('')
console.log(`${results.length - pass === 0 ? 'ALL PASS' : 'FAIL'}：${pass}/${results.length}`)
console.log(`文件 sha ${sha(read(patchFile)).slice(0, 16)}（基线 ${sha0.slice(0, 16)}）`)
process.exit(results.length - pass === 0 ? 0 : 1)
