/**
 * dsh-selfcheck —— 告警报告渲染（宿主半边、离线脚本、HTTP 路由共用）。
 *
 * 定位：把 `runChecks()` 产出的 findings 变成三样东西 ——
 *   · 人能读的 Markdown 报告（落盘到 `~/.dsh/selfcheck-ALERT.md`）
 *   · 可直接粘贴到新会话的开场白（用户拿着它去开新会话解决）
 *   · 前端 Toast 用的 JSON 载荷
 *
 * 硬约束（与本体一致）：**只读**。本模块只渲染内存里的数据，
 * 唯一被写入的文件由调用方（lib/index.js）负责，且只写自检自己的告警报告。
 */

/** 级别中文标签与排序权重。 */
export const TAG = { error: '错误', warn: '告警', info: '提示' }
const RANK = { error: 0, warn: 1, info: 2 }

/** 告警报告文件名（放在 DSH_HOME 下）。 */
export const ALERT_FILENAME = 'selfcheck-ALERT.md'

/** 前端读取告警的只读路由。 */
export const ALERT_ROUTE = '/selfcheck/alert'

/** 需要处理的问题（info 只是清点）。 */
export function problemsOf(state) {
  return (state?.findings ?? [])
    .filter((f) => f.level === 'error' || f.level === 'warn')
    .sort((a, b) => (RANK[a.level] ?? 9) - (RANK[b.level] ?? 9))
}

/**
 * 按 finding 类型给出可执行的处置步骤。
 *
 * 写在这里而不是散在报告里：同一类问题的处置动作是稳定的，
 * 报告、路由、工具三处共用一份文本，避免口径漂移。
 *
 * @param {object} finding 一条自检发现
 * @returns {string} 处置建议（多行文本）
 */
export function adviceFor(finding) {
  switch (finding?.code) {
    case 'lock-orphan':
      return [
        '孤儿写锁 —— 持锁进程已不存在，而 dsh 的 withFileLock **设计上不会接管已存在的锁**',
        '（源码注释：orphan recovery is an operator action），所以此后该 profile 的每次安装/更新',
        '都要先空等 120 秒再失败。处置（人工动作）：',
        "  1) 确认没有正在跑的安装/更新：Get-CimInstance Win32_Process | ? { $_.CommandLine -match 'pnpm|dsh.*plugin' }",
        `  2) 删除锁文件：Remove-Item -LiteralPath "${finding.target ?? '<锁文件路径>'}" -Force`,
        '  3) 验证通道恢复：dsh plugin --profile <profile> store path（正常应 < 2 秒返回）',
      ].join('\n')
    case 'lock-malformed':
      return '锁内容不是进程号，无法判定持有者。确认没有安装进行中后删除该锁文件即可恢复。'
    case 'lock-held':
      return '正常持锁（安装/更新进行中）。无需处理。'
    case 'pnpm-residue':
      return 'pnpm 临时残留：不阻塞安装/更新，可择机删除；反复出现说明有进程在安装中途被中断。'
    default:
      return finding?.hint ?? '按“位置”人工核查。'
  }
}

/**
 * 可直接粘贴到新会话的开场白 —— 用户拿着它开新会话即可让 AI 接手。
 *
 * @param {object} state 本轮自检状态
 * @param {string} reportPath 告警报告路径
 * @returns {string} 开场白文本
 */
export function openerText(state, reportPath) {
  const problems = problemsOf(state)
  const lines = []
  lines.push(
    `请读 ${reportPath} —— 这是 dsh-selfcheck 在 ${state?.at ?? '未知时间'} 检出的 profile 隐患清单，` +
      '按里面的处置建议帮我处理（自检本身只报告、不修改任何东西）。',
  )
  lines.push('')
  lines.push(
    `摘要：${state?.counts?.error ?? 0} 错误 / ${state?.counts?.warn ?? 0} 告警 / ${state?.counts?.info ?? 0} 提示` +
      `（触发来源：${state?.trigger ?? '未知'}）`,
  )
  for (const finding of problems) {
    lines.push(`- [${TAG[finding.level] ?? finding.level}] ${finding.code}：${finding.message}`)
  }
  return lines.join('\n')
}

/** 一行摘要（用于日志与 Toast 标题）。 */
export function summaryLine(state) {
  const counts = state?.counts ?? { error: 0, warn: 0, info: 0 }
  const parts = []
  if (counts.error > 0) parts.push(`${counts.error} 错误`)
  if (counts.warn > 0) parts.push(`${counts.warn} 告警`)
  if (counts.info > 0) parts.push(`${counts.info} 提示`)
  return parts.join(' / ') || '无'
}

/**
 * 完整 Markdown 告警报告。
 *
 * @param {object} state 本轮自检状态
 * @param {{reportPath: string}} options 选项
 * @returns {string} Markdown 文本
 */
export function alertMarkdown(state, options = {}) {
  const reportPath = options.reportPath ?? ALERT_FILENAME
  const problems = problemsOf(state)
  const infos = (state?.findings ?? []).filter((f) => f.level === 'info')
  const lines = []

  lines.push(`# ⚠ dsh-selfcheck 告警：${problems.length} 个待处理问题`)
  lines.push('')
  lines.push(`- 检出时间：${state?.at ?? '未知'}`)
  lines.push(`- 触发来源：${state?.trigger ?? '未知'}`)
  lines.push(`- 汇总：${state?.counts?.error ?? 0} 错误 · ${state?.counts?.warn ?? 0} 告警 · ${state?.counts?.info ?? 0} 提示`)
  lines.push(`- 检查项：${state?.checks ?? '?'} 个`)
  if (state?.lifecycle?.phase) {
    lines.push(`- 生命周期：${state.lifecycle.phase}${state.lifecycle.note ? ` —— ${state.lifecycle.note}` : ''}`)
  }
  lines.push(`- 报告路径：${reportPath}`)
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 一、把这段贴进新会话（可直接复制）')
  lines.push('')
  lines.push('```text')
  lines.push(openerText(state, reportPath))
  lines.push('```')
  lines.push('')
  lines.push('## 二、问题清单（需要处理）')
  lines.push('')

  problems.forEach((finding, index) => {
    lines.push(`### ${index + 1}. [${TAG[finding.level] ?? finding.level}] \`${finding.code}\``)
    lines.push('')
    lines.push(`- 检查项：\`${finding.check ?? '-'}\``)
    if (finding.target) lines.push(`- 位置：\`${finding.target}\``)
    lines.push(`- 详情：${finding.message}`)
    lines.push('')
    lines.push('**处置建议**')
    lines.push('')
    lines.push('```text')
    lines.push(adviceFor(finding))
    lines.push('```')
    lines.push('')
  })

  lines.push('## 三、提示级发现（不阻塞，仅清点）')
  lines.push('')
  if (infos.length === 0) {
    lines.push('（无）')
  } else {
    for (const finding of infos) {
      lines.push(`- [提示] \`${finding.code}\`${finding.target ? ` @ ${finding.target}` : ''}：${finding.message}`)
    }
  }
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('本自检**只读**：以上问题均未被自动处理；清理动作需要人工执行。')
  lines.push('问题修复后，任一次自检转好会自动退场，并把本文件改写为“已恢复”结论。')
  lines.push('')
  return lines.join('\n')
}

/**
 * 前端 Toast 用的 JSON 载荷。**只在武装（有 error/warn）时**才有意义；
 * 退场后路由被注销，前端拿不到它（自然静默）。
 *
 * @param {object} state 当前状态（每次请求读最新值）
 * @param {{reportPath: string}} options 选项
 * @returns {object} 可 JSON 序列化的载荷
 */
export function alertPayload(state, options = {}) {
  const reportPath = options.reportPath ?? ALERT_FILENAME
  const problems = problemsOf(state)
  return {
    active: problems.length > 0,
    at: state?.at ?? null,
    trigger: state?.trigger ?? null,
    counts: state?.counts ?? { error: 0, warn: 0, info: 0 },
    summary: summaryLine(state),
    lifecycle: state?.lifecycle?.phase ?? null,
    reportPath,
    opener: openerText(state, reportPath),
    markdown: problems.length > 0 ? alertMarkdown(state, { reportPath }) : '',
    problems: problems.map((finding) => ({
      level: finding.level,
      tag: TAG[finding.level] ?? finding.level,
      check: finding.check ?? null,
      code: finding.code ?? null,
      target: finding.target ?? null,
      message: finding.message ?? '',
      advice: adviceFor(finding),
    })),
  }
}
