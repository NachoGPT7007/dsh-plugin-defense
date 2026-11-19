/**
 * dsh-local-supervisor 的执行桥：把清单条目的装配动作交给执行器 dsh-super-injector。
 *
 * 本文件按需加载（工具被调用时才 import），因此不占插件启动路径。
 * 元插件**不自己装载** —— 只做准入判定，然后调用执行器的 dev_* 工具
 * （它们内部已串行化，并负责 fiber / junction / registry / client 模块表）。
 *
 * 安全边界（拒绝越界，宁可不做也不乱做）：
 *   1. 条目必须存在于清单 entries 中；
 *   2. 必须非 critical（保护执行器自身与关键件）；
 *   3. 本阶段只支持 channel=inject（link 通道要改 profile，另开许可）；
 *   4. 必须通过准入门禁；
 *   5. 必须在清单里带可用的源路径；
 *   6. 必须在**当前 profile 生效**（2026-09-29 新增：清单条目可声明 entries[i].profiles）。
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const UNINSTALL = 'dev_uninject_plugin'
const INSTALL = 'dev_inject_plugin'

/**
 * 判断 profile 内的插件链接是否「健康」：存在、是符号链接、且指向预期目标。
 * 只看 existsSync 会把「悬空链接」或「指向旧路径的链接」当成正常而跳过修复。
 * @param {string} linkPath 链接路径
 * @param {string} expectedTarget 预期指向
 * @returns {boolean}
 */
function isHealthyLink(linkPath, expectedTarget) {
  try {
    const st = lstatSync(linkPath)
    if (!st.isSymbolicLink()) return false
    return resolve(readlinkSync(linkPath)) === resolve(expectedTarget)
  } catch {
    return false
  }
}

const toolOf = (ctx, toolName) => {
  const definition = ctx.tools.get(toolName)
  return typeof definition?.execute === 'function' ? definition : null
}

const readManifest = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * profile 门禁（2026-09-29）：清单条目声明 `profiles` 时只在列出的 profile 生效。
 *
 * 口径与巡检**完全共用一套**（`await import('./index.js')` 取 appliesToProfile / profileNameOf），
 * 不另造第二套判定 —— 否则「巡检跳过、apply 照做」这种不对称会再次出现。
 * 当前 profile 取巡检报告里的 `report.profileDir`：它已按
 * 「配置覆盖 → 当前所在 profile（profileContext）→ 清单 policy.profileDir 兜底」解析，
 * 与产出该报告的巡检同源，因而两端结论必然一致。
 *
 * 退化规则（与 appliesToProfile 一致）：条目未声明 profiles / 声明全空 / 拿不到当前 profile
 * （report 尚未产出或 profileDir 为空）→ **一律放行**，宁可不拦，也不误拦。
 *
 * @param {object|null} report 最近一轮巡检报告（取其 profileDir）
 * @param {object|null|undefined} entry 清单条目（重新读清单得到的那一条，不用快照）
 * @param {string} action 被拒时回显的动作名（apply / restore）
 * @returns {Promise<string|null>} 拒绝原因（中文）；放行时返回 null
 */
const profileGate = async (report, entry, action) => {
  const { appliesToProfile, profileNameOf } = await import('./index.js')
  const profileName = profileNameOf(typeof report?.profileDir === 'string' ? report.profileDir : '')
  if (appliesToProfile(entry, profileName) !== false) return null
  const declared = (Array.isArray(entry?.profiles) ? entry.profiles : [])
    .filter((value) => typeof value === 'string' && value.trim() !== '')
  const label = typeof entry?.id === 'string' && entry.id !== ''
    ? entry.id
    : (typeof entry?.name === 'string' && entry.name !== '' ? entry.name : '(未命名条目)')
  return `ERROR: 条目 ${label} 声明只在 [${declared.join(', ')}] 生效，当前 profile 为 ${profileName === '' ? '未知' : profileName}，已拒绝 ${action}`
    + `（零副作用：未建 junction、未改 patch、未改 .state）`
}

/**
 * link 通道条目的「重装」（4c-2 方案 b）：**只校验 + 自愈 + 报告，不改装配真源**。
 *
 * link 条目的装配由 profile 的 package.json 两处决定，本工具不代改：
 *   1. dependencies["<包名>"] = "link:<源路径>"  → 决定 junction 是否被建立；
 *   2. dsh.profile.bundles[] 含 <包名>            → 决定 loader 是否装配它。
 * 工具负责：核对这两处与清单是否一致、跑一次 junction 自愈、把差异报告给人。
 */
const applyLinkEntry = async (report, entry, dir, ctx, api) => {
  const manifest = readManifest(report.manifestPath)
  // 优先用巡检报告里解析好的 profileDir（它已按「当前所在 profile」解析，见 index.js），
  // 清单的 policy.profileDir 只作兜底 —— 否则桌面端会把 link 校验打到 web 那一份上。
  const profileDir = typeof report?.profileDir === 'string' && report.profileDir !== ''
    ? report.profileDir
    : (typeof manifest?.policy?.profileDir === 'string' ? manifest.policy.profileDir : '')
  if (profileDir === '') return 'ERROR: 清单未声明 policy.profileDir 且拿不到当前 profile，无法定位 profile'
  const pkgPath = join(profileDir, 'package.json')
  const pkg = readManifest(pkgPath)
  if (pkg === null) return `ERROR: 读不到 profile package.json（${pkgPath}）`

  // 路径归一：大小写不敏感 + 反斜杠统一 + 去尾斜杠（清单与 profile 的斜杠写法可能不一致）
  const norm = (value) => String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
  const dep = pkg?.dependencies?.[entry.name]
  const depOk = typeof dep === 'string' && dep.startsWith('link:') && norm(dep.slice(5)) === norm(dir)
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  const bundleOk = bundles.includes(entry.name)

  const lines = [`link 通道重装 ${entry.id}`, `profile ${profileDir}`]
  lines.push(`【依赖声明】${dep === undefined ? '缺失' : String(dep)}${depOk ? ' ✅' : ' ⚠ 与清单源路径不一致'}`)
  lines.push(`【bundle 装配】${bundleOk ? '已在 dsh.profile.bundles ✅' : '不在 dsh.profile.bundles ⚠（该插件不会被装配）'}`)

  const heal = toolOf(ctx, 'dev_heal_links')
  if (heal === null) lines.push('【junction 自愈】dev_heal_links 不可用（执行器缺席？）')
  else {
    try {
      const out = await heal.execute({})
      lines.push(`【junction 自愈】${String(out).split('\n')[0]}`)
    } catch (error) {
      lines.push(`【junction 自愈】失败：${error?.message ?? error}`)
    }
  }

  if (depOk && bundleOk) {
    lines.push('⇒ 声明齐备（本工具不写装配真源）；若仍不生效，改 profile 后重启即可。')
  } else {
    lines.push('⇒ 需要人工修正 profile（本工具**不自动改写**装配真源）：')
    if (!depOk) lines.push(`   dependencies["${entry.name}"] = "link:${dir}"`)
    if (!bundleOk) lines.push(`   在 dsh.profile.bundles 中加入 "${entry.name}"`)
  }
  try {
    api?.refresh?.()
  } catch { /* 刷新失败不影响结论 */ }
  return lines.join('\n')
}
/** 按清单重装一个本地条目（先卸下再装回）。 */
export const applyEntry = async (report, args, ctx, api) => {
  const id = String(args?.id ?? '').trim()
  if (id === '') return 'ERROR: 需要 id 参数（清单条目的 id）'
  if (report === null) return 'ERROR: 尚未完成首次巡检，请稍后重试'

  // 重新读清单：不用巡检快照放行，避免"清单已改但快照陈旧"的越界。
  const manifest = readManifest(report.manifestPath)
  const entry = Array.isArray(manifest?.entries) ? manifest.entries.find((item) => item?.id === id) : undefined
  if (entry === undefined) return `ERROR: ${id} 不在清单监督范围内（拒绝越界操作）`
  // profile 门禁（2026-09-29）：本 profile 不生效的条目，一个动作都不许做 ——
  // 放在 critical / channel / 准入之前，保证在**任何**副作用（junction / patch / .state）之前就返回。
  const denied = await profileGate(report, entry, 'apply')
  if (denied !== null) return denied
  if (entry.critical === true) return `ERROR: ${id} 标记为 critical，元插件不得重装它`
  if (entry.channel !== 'inject' && entry.channel !== 'link') {
    return `ERROR: ${id} 的通道是 ${entry.channel}；目前支持 inject / link（copy / none 暂不支持）`
  }

  const row = report.entries.find((item) => item.id === id)
  if (row?.admission?.allowed !== true) {
    return `ERROR: ${id} 准入未通过：${(row?.admission?.deniedBy ?? ['未知']).join(',')}`
  }
  const dir = typeof entry.path === 'string' ? entry.path : (typeof entry.legacyPath === 'string' ? entry.legacyPath : '')
  if (dir === '') return `ERROR: ${id} 无可用源路径`

  // 4c-2（方案 b）：link 通道不走 dev_* 装卸，改为「校验 profile 真源 + junction 自愈 + 报告」
  if (entry.channel === 'link') return applyLinkEntry(report, entry, dir, ctx, api)

  const uninstall = toolOf(ctx, UNINSTALL)
  const install = toolOf(ctx, INSTALL)
  if (uninstall === null || install === null) return 'ERROR: 执行器工具不可用（dsh-super-injector 是否在役？）'

  const lines = [`重装 ${id}（channel=inject）`, `源 ${dir}`]
  try {
    const off = await uninstall.execute({ match: entry.name })
    lines.push(`【卸下】${String(off).split('\n')[0]}`)
  } catch (error) {
    lines.push(`【卸下】失败：${error?.message ?? error}`)
    return lines.join('\n')
  }
  try {
    const on = await install.execute({ dir })
    lines.push(...String(on).split('\n').filter((line) => line.trim() !== '').map((line) => `【装回】${line}`))
  } catch (error) {
    lines.push(`【装回】失败：${error?.message ?? error}`)
  }
  try {
    api?.refresh?.()
    lines.push('已触发一次巡检刷新。')
  } catch { /* 刷新失败不影响已完成的装配动作 */ }
  return lines.join('\n')
}

// ───────────────────────────── 监管层：root 管辖 executor ─────────────────────────────
// 链式分层的实际含义 —— supervisor（root）对 executor 拥有三个动作：
//   status  看它在不在、健康如何、保护标记是否仍在；
//   reload  重载它（只重建 fiber，不清除装配）；
//   restore 它整个缺席时的兜底恢复（此时它的 dev_* 工具已不存在，只能由 root 亲自补链）。
// restore 是「supervisor 不亲自装载」的唯一例外，且只在最坏情况下使用。

const FIBER = ['pending', 'loading', 'active', 'failed', 'disposed', 'unloading']

const entryOf = (ctx, name) => {
  try {
    for (const entry of ctx.loader.entries()) {
      const raw = entry.options?.name
      const label = typeof raw === 'string' ? raw : raw?.name
      if (typeof label === 'string' && label.includes(name)) return entry
    }
  } catch { /* 枚举失败按缺席处理 */ }
  return null
}

/** 执行器状态：在位与否、fiber、注入清单、保护标记。 */
const statusOf = (ctx, execName, report, execDir) => {
  const hit = entryOf(ctx, execName)
  const fiber = hit?.fiber ? (FIBER[hit.fiber.state] ?? `state:${hit.fiber.state}`) : '不在 loader'
  const lines = [`${execName} → ${fiber}`]
  // 注入清单复用最近一轮巡检的读数，避免重复读文件、也不依赖 DSH_HOME 是否在插件进程可见
  const registry = report?.environment?.registry
  lines.push(`  注入清单：${registry?.total !== undefined ? `${registry.total} 条（最近一轮巡检读数）` : '不可读'}`)
  const libFile = join(execDir, 'lib', 'index.js')
  if (existsSync(libFile)) {
    let text = ''
    try {
      text = readFileSync(libFile, 'utf8')
    } catch { /* 读不到就跳过这一项 */ }
    // 结构化多判据：单句字符串匹配无法区分「注释提到」与「真的拦得住」，
    // 也发现不了 TIER_PROTECTED 被清空、或某一条通道的拦截被上游 rebuild 抹掉。
    const guards = {
      名单: /const TIER_PROTECTED = \[[^\]]*dsh-super-injector[^\]]*dsh-local-supervisor/.test(text),
      判据函数: /function isTierProtected\(/.test(text),
      工具通道: /isTierProtected\(match\)\)\s*return `ERROR: 拒绝卸载监管层插件/.test(text),
      HTTP通道: /isTierProtected\(match\)\)\s*return send\(403/.test(text),
    }
    const passed = Object.values(guards).filter(Boolean).length
    const total = Object.keys(guards).length
    const missingGuards = Object.entries(guards).filter(([, ok]) => !ok).map(([k]) => k).join(' / ')
    lines.push(
      passed === total
        ? `  卸载保护：在位 ✅（${total}/${total} 项判据）`
        : `  卸载保护：降级 ⚠（${passed}/${total}，缺：${missingGuards}；上游 rebuild 会抹掉，需重做加固）`,
    )
  }
  return lines.join('\n')
}

/**
 * 监管层入口：root 对 executor 的操作。
 * @param {object|null} report 最新巡检报告（取清单路径）
 * @param {{action?: string}} args status | reload | restore
 */
export const executor = async (report, args, ctx, api) => {
  const action = String(args?.action ?? 'status').trim()
  const manifest = report === null ? null : readManifest(report.manifestPath)
  const tiers = manifest?.policy?.tiers ?? {}
  const rootName = tiers.root?.name ?? 'dsh-local-supervisor'
  const execName = tiers.executor?.name ?? 'dsh-super-injector'
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : []
  // 清单里存的是完整包名（@scope/name），而 tiers 用短名 —— 用 includes 双向容错
  const execEntry = entries.find((item) => typeof item?.name === 'string' && item.name.includes(execName)) ?? null
  const execDir = typeof execEntry?.path === 'string' ? execEntry.path : (typeof execEntry?.legacyPath === 'string' ? execEntry.legacyPath : '')

  if (action === 'status') {
    return [
      `root      ${rootName} → ${entryOf(ctx, rootName) === null ? '不在 loader ⚠' : '在位'}`,
      `executor  ${statusOf(ctx, execName, report, execDir)}`,
      `管辖      本地插件 ${(tiers.managed?.local ?? []).length} 个 · 第三方 git ${(tiers.managed?.externalGit ?? []).length} 个 · registry/market ${(tiers.managed?.externalRegistry ?? []).length} 个`,
    ].join('\n')
  }

  if (action === 'reload') {
    const tool = toolOf(ctx, 'dev_reload_package')
    if (tool === null) return `ERROR: 执行器工具不可用（dev_reload_package）—— 它可能已缺席，请用 action=restore`
    const out = await tool.execute({ packageName: execName })
    try {
      api?.refresh?.()
    } catch { /* 刷新失败不影响重载结果 */ }
    return `重载 ${execName}：\n${String(out)}`
  }

  if (action === 'restore') {
    // profile 门禁（2026-09-29）：restore 会**建 junction + loader.create**（改 profile 装配），
    // 属写入口，与 local_apply 同待遇 —— 执行器条目若声明了 profiles 且不含当前 profile，拒绝。
    // （reload 不加：它只重建 fiber，不碰 junction / patch / .state，不构成 profile 装配写入。）
    const denied = await profileGate(report, execEntry, 'restore')
    if (denied !== null) return denied
    if (entryOf(ctx, execName) !== null) return `${execName} 已在 loader 中，无需恢复`
    if (execDir === '' || !existsSync(execDir)) return `ERROR: 找不到 ${execName} 的源目录（清单 legacyPath 缺失或不存在）`
    const profileDir = typeof report?.profileDir === 'string' && report.profileDir !== ''
      ? report.profileDir
      : (typeof manifest?.policy?.profileDir === 'string' ? manifest.policy.profileDir : '')
    if (profileDir === '') return 'ERROR: 清单未声明 policy.profileDir 且拿不到当前 profile，无法定位 profile'
    const link = join(profileDir, 'node_modules', ...execName.split('/'))
    const lines = [`兜底恢复 ${execName}`]
    let created = false
    try {
      if (isHealthyLink(link, execDir)) {
        lines.push('  junction 健康，跳过')
      } else {
        if (existsSync(link)) {
          rmSync(link, { recursive: true, force: true })
          lines.push('  清理不健康 junction（悬空或指向其他目标）')
        }
        mkdirSync(dirname(link), { recursive: true })
        symlinkSync(execDir, link, 'junction')
        created = true
        lines.push(`  已补 junction：${link}`)
      }
      await ctx.loader.create({ name: execName })
      lines.push('  loader.create 已执行')
    } catch (error) {
      // 回滚：本次新建的链接若装配失败，留着会让后续健康检查误判为「已就位」
      if (created) {
        try {
          rmSync(link, { recursive: true, force: true })
          lines.push('  已回滚 junction')
        } catch {
          lines.push('  junction 回滚失败，需人工检查')
        }
      }
      lines.push(`  失败：${error?.message ?? error}`)
      return lines.join('\n')
    }
    try {
      api?.refresh?.()
    } catch { /* 刷新失败不影响恢复结果 */ }
    return lines.join('\n')
  }

  return `ERROR: 未知 action "${action}"（支持 status / reload / restore）`
}
