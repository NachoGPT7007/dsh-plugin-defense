#!/usr/bin/env node
/**
 * gen-safe-mode.mjs —— 按「当前 profile 的实际装配」生成安全模式 overlay。
 *
 * 为什么要有生成器：safe-mode.yml 曾经是一份写死的清单，两端共用。结果是
 * WSL 侧 28 条里 13 条在本机不存在，而 skillhub / mcp-manager / mornye-observation
 * 这些真正在跑的功能插件又没被冻结 —— 按下 safe.cmd 以为冻住了，其实没冻。
 * 清单会随装配漂移，所以只保留「保留集」这一份人工判断，其余每次现算。
 *
 * 保留集（刻意短，改这里就等于改安全模式的语义）：
 *   · 官方本体与核心：@deepseek-ai/* 中非 experimental 的全部
 *   · UI 修复入口：dshmarket / @deepseek-ai/dsh-market
 *   · 监督层与本地修复层：见 RESERVED
 * 其余一律 disabled: true —— 包括所有第三方包与官方 experimental 包。
 *
 * 用法：
 *   node scripts/gen-safe-mode.mjs                    # 打印到 stdout（默认 web / official 预设）
 *   node scripts/gen-safe-mode.mjs --preset repair    # 官方本体 + 修复入口（用于「进得去也要能修」）
 *   node scripts/gen-safe-mode.mjs --profile web --out safe-mode.web.yml
 *   node scripts/gen-safe-mode.mjs --check            # 只统计，不输出
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const valueOf = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i !== -1 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const hasFlag = (name) => argv.includes(`--${name}`)

const profile = valueOf('profile', process.env.DSH_PROFILE ?? 'web')
const outFile = valueOf('out', '')
const checkOnly = hasFlag('check')
/**
 * 预设：
 *   official —— 只保留官方本体（@deepseek-ai/ 非 experimental）。通用性最好：
 *               任何人装的 DSH 都有这些包，换机器也不会失效。代价是界面可能只剩骨架
 *               （web-ui-compat/settings/i18n 是第三方包，会被一并冻结），且进安全模式后
 *               手上没有任何工具可以修东西。
 *   repair   —— official + 修复入口 + 监督层 + 本地修复层。用来「进得去也要能修」。
 */
const preset = valueOf('preset', 'official')
if (preset !== 'official' && preset !== 'repair') {
  console.error(`未知 preset：${preset}（可选 official / repair）`)
  process.exit(2)
}

/**
 * 安全模式保留集：破坏其中任何一个都会让「安全模式」不再能用来修东西。
 *
 * 按 entry id 匹配 —— 同一包可能挂多个 entry，按 name 匹配会漏。
 * web-ui-compat / settings / i18n 是界面本体，market / plugin-manager 是修复入口：
 * 冻掉它们，安全模式里既看不见界面也装不回插件，等于自断手脚。
 */
const RESERVED_IDS = new Set([
  // UI 核心（界面本体，缺了就是白屏）
  'web-ui-compat',
  'web-ui-settings',
  'web-ui-i18n',
  // 修复入口（安全模式存在的意义就是用它修东西）
  'web-ui-market',
  'web-ui-plugin-manager',
  'plugin-manager',
  'tool-plugin-manager',
  'dshmarket',
  'dsh-market',
  // 监督层
  'super-injector',
  'local-supervisor',
  // 本地修复层
  'optimized-package',
  'protocol-layer',
  'selfcheck',
])

/** 保留集的 name 兜底（id 因装配方式而异时仍能命中）。 */
const RESERVED_NAMES = new Set([
  '@dsh-external/dsh-super-injector',
  'dsh-local-supervisor',
  'dsh-optimized-package',
  'dsh-protocol-layer',
  'dsh-selfcheck',
  '@linxin666/dsh-web-all',
  '@linxin666/dsh-client-ui-web-ui-settings',
  '@linxin666/dsh-i18n',
  '@linxin666/dsh-client-ui-market',
  '@linxin666/dsh-client-ui-plugin-manager',
  '@deepseek-ai/dsh-market',
  'dshmarket',
])

/**
 * 判定是否冻结。只冻「增强」，不冻「本体」：
 * - 保留集（UI 核心 / 修复入口 / 监督层 / 本地修复层）一律保留
 * - @deepseek-ai/ 中除 experimental 外一律保留（timer/hmr/session/llm 这些基础服务都在其中）
 * - 官方 experimental 包一律冻结（最小可用集不保留实验能力）
 * - 其余（第三方 + 本地增强）一律冻结
 */
function shouldFreeze(id, name) {
  if (name.startsWith('@deepseek-ai/dsh-experimental-')) return true
  if (name.startsWith('@deepseek-ai/')) return false
  // 非官方包：official 预设一律冻结；repair 预设保留修复入口（否则进得去、修不了）
  if (preset === 'repair' && (RESERVED_IDS.has(id) || RESERVED_NAMES.has(name))) return false
  return true
}

/** 从 `dsh --profile <p> --dump-config` 解析顶层 entry（- id 紧跟 name 才算）。 */
function readEntries() {
  let dump
  try {
    dump = execFileSync('dsh', ['--profile', profile, '--dump-config'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'], // 忽略 not-found 噪音
    })
  } catch (error) {
    console.error(`读取 ${profile} 装配失败：${error.message}`)
    process.exit(2)
  }
  const lines = dump.split('\n')
  const seen = new Set()
  const entries = []
  for (let i = 0; i < lines.length; i += 1) {
    const idMatch = /^- id: (\S+)$/.exec(lines[i])
    if (idMatch === null) continue
    const nameMatch = /^ {2}name: ['"]?([^'"\n]+)['"]?$/.exec(lines[i + 1] ?? '')
    if (nameMatch === null) continue // config 内部的 id，不是顶层 entry
    if (seen.has(idMatch[1])) continue // 同 id 多次出现，只取一次
    seen.add(idMatch[1])
    entries.push({ id: idMatch[1], name: nameMatch[1].trim() })
  }
  return entries
}

const entries = readEntries()
const frozen = entries.filter((entry) => shouldFreeze(entry.id, entry.name))
const kept = entries.filter((entry) => !shouldFreeze(entry.id, entry.name))

if (checkOnly) {
  console.log(`profile ${profile}：装配 ${entries.length} 个 entry`)
  console.log(`保留 ${kept.length} 个：`)
  for (const e of kept) console.log(`  ${e.id}  (${e.name})`)
  console.log(`冻结 ${frozen.length} 个：`)
  for (const e of frozen) console.log(`  ${e.id}  (${e.name})`)
  process.exit(0)
}

const header = [
  '# 安全模式 overlay —— 由 scripts/gen-safe-mode.mjs 生成，请勿手改。',
  `# 预设：${preset}` + (preset === 'official' ? '（只保留官方本体，通用性最好）' : '（官方本体 + 修复入口）'),
  `# 生成时间：${new Date().toISOString()} · profile：${profile} · 装配 ${entries.length} 个`,
  '#',
  '# 启动：dsh --profile ' + profile + ' --patch <本文件>',
  '# 退出：Ctrl+C。overlay 不参与正常装配，下次普通启动即回到完整模式。',
  '#',
  '# 设计：只冻「增强」，不冻「本体」——官方 @deepseek-ai/* 非 experimental 保留，',
  '#       保留集见脚本 RESERVED；其余（第三方 + 本地增强）全部 disabled。',
  '#       纯静态 disabled: true，不含 !!js 求值，可审计、零求值风险。',
  '#',
  `# 保留 ${kept.length} 个：${kept.map((e) => e.id).join(', ')}`,
  '# ═══════════════════════════════════════════════════════════════════════',
  '',
].join('\n')

const body = frozen.map((e) => `- id: '${e.id}'\n  disabled: true`).join('\n')
const text = `${header}\n${body}\n`

if (outFile !== '') {
  writeFileSync(outFile, text, 'utf8')
  console.log(`已生成 ${outFile}：保留 ${kept.length} / 冻结 ${frozen.length}`)
} else {
  process.stdout.write(text)
}
