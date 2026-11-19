/**
 * dsh-selfcheck —— DSH 自检（只读，用完即走）。
 *
 * 定位：与 dsh-optimized-package 平行 —— 它专管功能优化，本包专管自检。
 *
 *   · 按类装载检查项 —— 本体只做调度、汇总、报告；具体逻辑住在 checks/ 里。
 *     新增一类问题 = 新增一个 checks/<类别>.mjs + 注册表登记一行，本体不动。
 *   · **只读** —— 不改 profile、不删锁、不装插件、不联网；唯一的写是自己的状态文件。
 *   · **事件触发 + 用完即走** —— 不做常驻轮询；只在启动时醒来一次，且**无异常就退场**。
 *
 * 生命周期（这就是它的全部存在方式）：
 *
 *   宿主启动 → 跑一轮自检
 *        ├─ 无 error/warn（info 不算异常）→ **立刻退场**：不注册工具、不挂监听，
 *        │                                  本次生命周期结束，零资源占用
 *        └─ 有 error/warn                → 武装：注册查询工具 + 挂冲突监听，保持常驻，
 *                                          等你修复；修复后任一次自检转好即自动退场
 *
 * 为什么孤儿锁不需要轮询：它的特点是「形成时静默」—— 持锁进程死掉的那一刻，
 * 锁文件本身没有任何变化，不产生任何文件事件。它能被发现的自然时机就是
 * 「下一次有人来看它」，也就是启动时。轮询只是用更高的常态成本换同样一条信息。
 *
 * 为什么「退场」不等于「卸载自己」：
 *   dsh-super-injector 的 SPEC 规范 1.3 记录了一个契约——loader 会把「非 loader 行为
 *   的 fiber dispose」视为异常，给 entry 标记 `disabled: true` 并**写回 profile 配置**，
 *   于是插件下次启动不再加载（"早期踩坑根因"）。所以自我卸载会污染配置、丢失自检能力。
 *   本包改为**惰性退场**：释放全部资源（工具 / 监听 / watcher / effect），保留一个
 *   什么都不做的 fiber 外壳。效果等同「kill 掉自己」，但零契约风险、不写任何配置。
 *   下次宿主启动时，它照常被 bundles 装配、照常自检。
 *
 * 为什么不做「自动挂靠子插件」：动态装配是 loader 契约级的高危动作，dsh-super-injector
 * 已用 382KB lib 把坑填平，本包不重复付那笔代价 —— 用目录内模块化达成同样的
 * 「可扩展、不臃肿」。
 *
 * 工程约束：
 *   · 零依赖、零构建 —— 只用 node 内建模块，直接跑 lib/*.js；
 *   · 启动轻 —— 首次自检排到下一 tick，装配路径不背 IO；
 *   · 不崩 —— 单个检查项异常就地隔离；状态文件写不进只告警；无问题不打印（反噪音）；
 *   · 工具面最小 —— 只在**确实有问题**时才注册那 1 个只读工具（工具目录体积 =
 *     首轮 prefill 成本）；无异常时连工具都不注册。
 */

import { closeSync, existsSync, openSync, readSync, statSync, watch, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { CHECKS } from './checks/index.js'
import { ALERT_FILENAME, ALERT_ROUTE, alertMarkdown, alertPayload } from './report.js'
import { recycleFile } from './recycle.js'

export const name = 'dsh-selfcheck'

/** tools：有问题时注册只读查询工具。不 inject loader —— 自检不碰装配。 */
export const inject = ['tools']

/** 工具 I/O 样板与入参 schema（沿用本地插件惯例）。 */
const TEXT = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }
const NO_ARGS = { type: 'object', properties: {}, additionalProperties: false }

/** 排序权重与中文标签。 */
const RANK = { error: 0, warn: 1, info: 2 }
const TAG = { error: '错误', warn: '告警', info: '提示' }

/**
 * 冲突特征：市场日志里出现这些字样，即认为刚发生过一次冲突。
 * 前三项分别对应写锁超时、装配 id 冲突、pnpm 文件占用。
 */
const CONFLICT_PATTERN =
  /timed out waiting for the writer lock|duplicate loader entry id|ERR_PNPM_EPERM|being used by another process/

/**
 * 进程存活探针（语义借鉴 @linxin666/dsh-doctor 的 pidAlive）。
 * signal 0 只做存在性与权限检查，不真的发送信号。
 *
 * @param {number} pid 进程号
 * @returns {boolean} 是否存活
 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM = 进程确实存在，只是当前用户无权向它发信号 → 仍视为存活。
    return error?.code === 'EPERM'
  }
}

/** 空计数表。deferrable 统计「可延迟的家务项」，不参与是否常驻的判定。 */
function emptyCounts() {
  return { error: 0, warn: 0, info: 0, deferrable: 0 }
}

/**
 * 是否算「需要处理」——info 只是清点，不触发常驻。
 * deferrable 的 warn 同样不触发：它是「该做但可以晚点做」的状态陈述
 * （例如「39 张卡没标 lifecycle」），若算作异常，这项清点结论会让自检永久 armed。
 */
function isAbnormal(counts) {
  return counts.error > 0 || (counts.warn - (counts.deferrable ?? 0)) > 0
}

/**
 * 跑一遍全部检查项 —— 纯函数、无副作用、永不抛出。
 * 本体与离线报告脚本共用它，保证只有一套判定逻辑。
 *
 * @param {object} context 检查项上下文
 * @returns {{findings: Array<object>, counts: {error: number, warn: number, info: number}}}
 */
export function runChecks(context) {
  const findings = []
  for (const check of CHECKS) {
    try {
      const result = check?.detect?.(context)
      if (Array.isArray(result)) findings.push(...result)
    } catch (error) {
      // 单个检查项炸掉不影响其他检查项，也不影响宿主。
      findings.push({
        level: 'warn',
        check: check?.id ?? 'unknown',
        code: `${check?.id ?? 'unknown'}-crashed`,
        message: `检查项异常（已就地隔离）：${error?.message ?? error}`,
      })
    }
  }

  findings.sort((a, b) => (RANK[a.level] ?? 9) - (RANK[b.level] ?? 9))
  const counts = emptyCounts()
  for (const finding of findings) {
    if (counts[finding.level] !== undefined) counts[finding.level] += 1
    if (finding.deferrable === true) counts.deferrable += 1
  }

  return { findings, counts }
}

/** 一行摘要（用于日志，避免刷屏）。 */
function summarize(state) {
  const { counts } = state
  const parts = []
  if (counts.error > 0) parts.push(`${counts.error} 错误`)
  if (counts.warn > 0) parts.push(`${counts.warn} 告警`)
  if (counts.info > 0) parts.push(`${counts.info} 提示`)
  return `${parts.join(' / ')} —— 调用 selfcheck 查看详情`
}

/** 完整文本报告（本体工具与离线报告脚本共用）。 */
export function renderReport(state) {
  const lines = []
  lines.push(`dsh-selfcheck · ${state.at ?? '未运行'} · 触发=${state.trigger ?? '-'} · ${state.checks} 个检查项`)
  lines.push(`汇总：${state.counts.error} 错误 · ${state.counts.warn - (state.counts.deferrable ?? 0)} 告警 · ${state.counts.deferrable ?? 0} 可延迟 · ${state.counts.info} 提示`)
  if (state.lifecycle?.phase) {
    lines.push(`生命周期：${state.lifecycle.phase}${state.lifecycle.note ? ` —— ${state.lifecycle.note}` : ''}`)
  }
  lines.push('')

  if (state.findings.length === 0) {
    lines.push('未发现问题。')
    return lines.join('\n')
  }

  for (const finding of state.findings) {
    lines.push(`[${TAG[finding.level] ?? finding.level}] ${finding.code}`)
    lines.push(`  ${finding.message}`)
    if (finding.target) lines.push(`  位置：${finding.target}`)
    if (finding.hint) lines.push(`  处理：${finding.hint}`)
  }

  lines.push('')
  lines.push('本自检只读：以上问题均未自动处理。')
  return lines.join('\n')
}

/**
 * 当前宿主所在的 profile 名（web 端 = web，桌面端 = desktop）。
 *
 * 2026-09-29 桌面端适配：市场日志在 `profiles/<profile>/.dsh-market/` 下按 profile 分目录，
 * 原来写死 'web' —— 桌面端会去盯 web 那份日志（盯错了对象，还可能与 web 实例重复触发）。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx 宿主上下文
 * @returns {string} profile 名
 */
function resolveProfileName(ctx) {
  try {
    const pc = ctx?.get?.('profileContext')
    const dir = typeof pc?.dir === 'string' ? pc.dir : ''
    const fromDir = dir === '' ? '' : basename(dir)
    if (fromDir !== '') return fromDir
    if (typeof pc?.name === 'string' && pc.name !== '') return pc.name
  } catch { /* profileContext 不可用：回落 */ }
  return process.env.DSH_PROFILE || 'web'
}

/**
 * 装配。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx 宿主上下文（需 tools）。
 * @param {{enabled?: boolean, statePath?: string, pluginsRoot?: string,
 *          watchConflictLog?: boolean}} [config] 装配配置
 */
export function apply(ctx, config = {}) {
  const say = (level, text) => {
    try {
      ctx.logger[level](`[${name}] ${text}`)
    } catch {
      /* 日志失败不影响自检 */
    }
  }

  if (config?.enabled === false) {
    say('info', '已在配置中禁用，跳过')
    return
  }

  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const statePath =
    typeof config?.statePath === 'string' && config.statePath !== ''
      ? config.statePath
      : join(home, `${name}.state.json`)
  const pluginsRoot =
    typeof config?.pluginsRoot === 'string' && config.pluginsRoot !== ''
      ? config.pluginsRoot
      : join(home, 'profiles')

  /**
   * 告警报告路径。它只在“有 error/warn”期间存在：
   * 武装时写入，退场（问题已解决）时**送回收站** —— 不留历史文件，避免 harness 积压。
   *
   * 默认与状态文件同目录（测试只要改 statePath 就自动隔离，不会碰到真实 DSH_HOME）。
   */
  const alertPath =
    typeof config?.alertPath === 'string' && config.alertPath !== '' ? config.alertPath : join(dirname(statePath), ALERT_FILENAME)

  /** 检查项统一上下文 —— 检查项只能通过它拿数据，便于测试时替换根目录。 */
  const context = { name, home, pluginsRoot, profileName: resolveProfileName(ctx), statePath, pidAlive }

  let last = { plugin: name, version: 1, at: undefined, trigger: undefined, checks: CHECKS.length, counts: emptyCounts(), findings: [], lifecycle: { phase: 'init', note: '' } }
  let lastNoise = ''
  let running = false

  /** 武装期间持有的资源清理函数。退场时全部执行。 */
  const disposers = []
  let armed = false
  let stoodDown = false

  const persist = (state) => {
    try {
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    } catch (error) {
      say('warn', `状态文件写入失败：${error?.message ?? error}`)
    }
  }

  /** 写告警报告（问题未解决期间才存在）。失败只告警，不影响自检本身。 */
  const writeAlert = (state) => {
    try {
      writeFileSync(alertPath, alertMarkdown(state, { reportPath: alertPath }), 'utf8')
    } catch (error) {
      say('warn', `告警报告写入失败（前端提示与工具输出不受影响）：${error?.message ?? error}`)
    }
  }

  /**
   * 回收告警报告 —— 问题解决后它不再有意义，留着就是积压。
   * 走系统回收站（可还原），失败兜底删除；两种结果都写下真实投放方式。
   */
  const dropAlert = () => {
    try {
      const result = recycleFile(alertPath)
      if (result.mode === 'recycle-bin' || result.mode === 'deleted') {
        say('info', `告警报告已回收（${result.mode}）：${alertPath}`)
      } else if (result.mode === 'failed') {
        say('warn', `告警报告回收失败：${result.detail ?? '未知原因'}`)
      }
    } catch (error) {
      say('warn', `告警报告回收异常（已隔离）：${error?.message ?? error}`)
    }
  }

  /**
   * 跑一轮全部检查项。同步执行（检查项都是轻量文件读），带反重入保护。
   *
   * @param {string} trigger 触发来源（startup / conflict:* / tool）
   * @returns {object} 本轮状态
   */
  const run = (trigger) => {
    if (running) return last
    running = true
    try {
      const { findings, counts } = runChecks(context)

      last = {
        plugin: name,
        version: 1,
        at: new Date().toISOString(),
        trigger,
        checks: CHECKS.length,
        counts,
        findings,
        lifecycle: last.lifecycle,
      }
      persist(last)

      // 有问题才落盘告警报告；干净时不写（回收由退场流程负责，不留历史文件）。
      if (isAbnormal(counts)) writeAlert(last)

      // 反噪音：只在存在问题、且与上次摘要不同的时候写日志。
      const noise = isAbnormal(counts) ? summarize(last) : ''
      if (noise !== '' && noise !== lastNoise) {
        say(counts.error > 0 ? 'error' : 'warn', noise)
      }
      lastNoise = noise

      return last
    } finally {
      running = false
    }
  }

  /** 武装：有问题时才注册查询工具并挂冲突监听，保持常驻等你修复。 */
  const arm = () => {
    if (armed) return
    armed = true
    stoodDown = false

    // 查询入口：只有确实有问题时才占用工具 schema。
    try {
      const offTool = ctx.tools.register({
        name: 'selfcheck',
        description: 'DSH 自检（只读）：按类报告 profile 孤儿写锁、pnpm 残留等隐患；只报告不改动。',
        parameters: NO_ARGS,
        output: TEXT,
        execute: async () => {
          const state = run('tool')
          const text = renderReport(state)
          // 修复后复查：转好即退场（延到本次调用返回之后，避免注销正在执行的工具）。
          if (!isAbnormal(state.counts)) setTimeout(() => settle(state, '修复后复查无异常'), 0)
          return text
        },
      })
      if (typeof offTool === 'function') {
        disposers.push(offTool)
        ctx.effect(() => offTool, `${name}: selfcheck`)
      }
    } catch (error) {
      say('warn', `工具注册失败：${error?.message ?? error}`)
    }

    // 冲突信号一：插件状态转入 failed。
    try {
      const offStatus = ctx.on?.('internal/status', (fiber) => {
        try {
          const state = fiber?.state
          // cordis 的 Fiber.state 是数值索引（3 = failed）；兼容字符串形态。
          if (state === 'failed' || state === 3) settle(run('conflict:status'), '冲突事件')
        } catch {
          /* 监听器自身异常不得外泄 */
        }
      })
      if (typeof offStatus === 'function') {
        disposers.push(offStatus)
        ctx.effect(() => offStatus, `${name}: status-watch`)
      }
    } catch (error) {
      say('info', `装配状态监听不可用（降级）：${error?.message ?? error}`)
    }

    // 冲突信号二：市场日志出现冲突特征。
    if (config?.watchConflictLog !== false) {
      const closeWatcher = watchConflictLog(context, () => settle(run('conflict:log'), '冲突事件'), say)
      if (typeof closeWatcher === 'function') disposers.push(closeWatcher)
    }

    // 告警路由：**只在武装期间存在**；退场即注销 —— 前端拿不到就 404，自然静默。
    // 失败一律降级（报告文件仍在，工具仍可用），绝不因为一个路由拖垮自检。
    try {
      ctx.inject(['webServer'], (hostCtx) => {
        try {
          const offRoute = hostCtx.webServer.register({
            kind: 'exact',
            path: ALERT_ROUTE,
            handler: (request, response) => {
              if (request.method !== 'GET') {
                response.writeHead(405, { allow: 'GET' })
                response.end()
                return
              }
              let body = '{"active":false}'
              try {
                body = JSON.stringify(alertPayload(last, { reportPath: alertPath }))
              } catch {
                /* 载荷构造失败也返回合法 JSON，前端只会静默 */
              }
              response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              response.end(body)
            },
          })
          if (typeof offRoute === 'function') {
            disposers.push(offRoute)
            ctx.effect(() => offRoute, `${name}: alert-route`)
          }
        } catch (error) {
          say('info', `告警路由注册失败（降级为只看报告文件）：${error?.message ?? error}`)
        }
      })
    } catch (error) {
      say('info', `webServer 不可用（降级为只看报告文件）：${error?.message ?? error}`)
    }

    last = { ...last, lifecycle: { phase: 'armed', note: '发现待处理问题，保持常驻以便复查' } }
    if (last.at !== undefined) {
      persist(last)
      // 报告要反映 armed 阶段：run() 里那次写入时 lifecycle 还是 init。
      writeAlert(last)
    }
    say('info', '发现待处理问题 → 保持常驻以便复查；修复后自动退场')
  }

  /**
   * 退场：释放全部资源，本次生命周期结束。
   *
   * 这不是「卸载 fiber」——那会触发 loader 的 disabled 标记并写回配置（见文件头说明）。
   * 这里只是把本包注册过的一切（工具 / 监听 / watcher / effect）全部撤掉，
   * 外壳留着什么都不做，等价于「kill 掉自己」。
   *
   * @param {string} reason 退场原因（写日志用）
   */
  const standDown = (reason) => {
    if (!armed) return
    armed = false
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* 单项清理失败不影响其余 */
      }
    }
    // 问题已解决：告警报告不再有意义 —— 送回收站，不留历史文件（避免 harness 积压）。
    dropAlert()
    last = { ...last, lifecycle: { phase: 'stood-down', note: reason } }
    if (last.at !== undefined) persist(last)
    say('info', `自检无异常 → 已退场（${reason}）：释放全部资源，本次生命周期结束；下次宿主启动会重新自检`)
  }

  /**
   * 每轮自检后的收尾：有异常就武装常驻，无异常就退场。
   *
   * @param {object} state 本轮状态
   * @param {string} reason 触发来源描述
   */
  const settle = (state, reason) => {
    if (isAbnormal(state.counts)) {
      arm()
      return
    }
    if (armed) {
      standDown(reason)
      return
    }
    // 从未武装过（启动即干净）：记录一次退场，不占用任何资源。
    if (!stoodDown) {
      stoodDown = true
      dropAlert() // 兜底：上次进程被强杀可能留下报告文件
      last = { ...last, lifecycle: { phase: 'stood-down', note: `${reason}：无异常，未注册任何资源` } }
      if (last.at !== undefined) persist(last)
      say('info', `启动自检无异常（${reason}）→ 不注册任何资源，直接退场；下次宿主启动会重新自检`)
    }
  }

  // ── 唯一的启动动作：排到下一 tick 跑一轮自检，然后按结果决定武装还是退场 ──
  const timer = setTimeout(() => {
    try {
      settle(run('startup'), '启动自检')
    } catch (error) {
      say('warn', `启动自检异常（已隔离）：${error?.message ?? error}`)
    }
  }, 0)
  if (typeof timer?.unref === 'function') timer.unref()
  try {
    ctx.effect(() => () => clearTimeout(timer), `${name}: startup`)
  } catch {
    /* effect 不可用也不影响自检本身 */
  }
}

/**
 * 盯住市场日志，出现冲突特征就触发一次复查。返回关闭函数（供退场使用）。
 *
 * 只在武装期间存在：日志是追加写的，写入即产生文件事件，因此不需要轮询。
 * 任何环节失败都降级为「无此监听」，绝不抛给宿主。
 *
 * @param {{pluginsRoot: string}} context 自检上下文
 * @param {() => void} trigger 触发回调
 * @param {(level: string, text: string) => void} say 日志
 * @returns {(() => void) | undefined} 关闭函数
 */
function watchConflictLog(context, trigger, say) {
  // 按**当前所在 profile** 找市场日志（context.profileName 由 apply() 解析；缺省回落到 web）
  const logPath = join(context.pluginsRoot, context.profileName ?? 'web', '.dsh-market', 'log.ndjson')
  if (!existsSync(logPath)) return undefined

  let offset = 0
  try {
    offset = statSync(logPath).size
  } catch {
    return undefined
  }

  let watcher
  try {
    watcher = watch(logPath, () => {
      try {
        const size = statSync(logPath).size
        if (size < offset) {
          offset = size // 文件被截断或轮转，重新对齐
          return
        }
        if (size === offset) return

        const length = size - offset
        const buffer = Buffer.alloc(length)
        const fd = openSync(logPath, 'r')
        try {
          readSync(fd, buffer, 0, length, offset)
        } finally {
          closeSync(fd)
        }
        offset = size

        if (CONFLICT_PATTERN.test(buffer.toString('utf8'))) trigger()
      } catch {
        /* 读到一半文件又变了：交给下一个事件 */
      }
    })
  } catch (error) {
    say('info', `冲突日志监听不可用（降级）：${error?.message ?? error}`)
    return undefined
  }

  return () => {
    try {
      watcher.close()
    } catch {
      /* 已关闭 */
    }
  }
}
