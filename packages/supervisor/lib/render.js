/**
 * dsh-local-supervisor 的文本渲染层。
 * 单独成文件并按需 import：工具是偶发调用，不必占用插件启动时的解析路径。
 */

const pad = (value, width) => String(value ?? '').padEnd(width).slice(0, width)

/** `local_list`：全条目对照表。 */
export const list = (report) => {
  if (report === null) return '尚未完成首次巡检，请稍后重试。'
  // 本 profile 的巡检范围：被 profiles 过滤掉的条目不在下表内，必须显式说明（否则与其他 profile 的表对不上时无从解释）。
  const scopeNote = report.summary.skipped > 0 ? ` · 按 profiles 跳过 ${report.summary.skipped} 条` : ''
  const lines = [`本地插件清单 ${report.root} —— 本地 ${report.entries.length} 条目（监督范围）${scopeNote}`, `外部补丁目标 ${report.summary.external ?? 0} 个不在此列（第三方通道拉取，见 externalTargets）`, '']
  lines.push(`  ${pad('id', 30)}${pad('启用', 6)}${pad('通道', 8)}${pad('装配', 11)}${pad('准入', 6)}熔断`)
  for (const row of report.entries) {
    const where = row.state === 'retired' ? 'retired'
      : row.loader.found ? row.loader.fiberState
        : row.installTarget.found ? (row.installTarget.exists ? 'copied' : 'missing') : 'not-found'
    lines.push(`  ${pad(row.id, 30)}${pad(row.enabled ? '是' : '否', 6)}${pad(row.channel, 8)}${pad(where, 11)}`
      + `${pad(row.state === 'retired' ? '—' : row.admission.allowed ? '允许' : '拒绝', 6)}${report.quarantine.items[row.id]?.status ?? '-'}`)
  }
  return lines.join('\n')
}

/** `local_doctor`：体检报告。 */
export const doctor = (report) => {
  if (report === null) return '尚未完成首次巡检，请稍后重试。'
  const lines = [
    `监督者 ${report.supervisor}（${report.phase}）`,
    `巡检 ${report.checkedAt} · ${report.durationMs}ms · 间隔 ${report.intervalMs}ms`,
    `运行时 DSH ${report.runtime.dshVersion ?? '未知'} · Node ${report.runtime.nodeVersion} · 版本门禁 ${report.runtime.enforceVersionRange ? '拦截' : '仅告警'}`,
    `清单 ${report.manifestOk ? '正常' : '不可读（已降级）'} · 本地 ${report.summary.entries} 条目（监督）· 外部 ${report.summary.external ?? 0} 个（不监督，仅补丁落点）· ${report.summary.errors} 错误 / ${report.summary.warnings} 告警 / ${report.summary.infos} 提示`,
  ]
  // profiles 字段的跳过项：不算问题、不进 findings，但必须可见 —— 否则「规则生效」与「清单里没这条」无法区分。
  const scope = report.profileScope
  if (Array.isArray(scope?.skipped) && scope.skipped.length > 0) {
    lines.push(`本 profile（${scope.profile === '' || scope.profile === undefined ? '未知' : scope.profile}）生效 ${scope.effective} / 共 ${scope.total} 条 · 按 profiles 跳过 ${scope.skipped.length} 条（不巡检 · 不记账 · 不熔断）：${scope.skipped.join('、')}`)
  }
  const actionable = report.findings.filter((finding) => finding.level !== 'info')
  lines.push('', actionable.length === 0 ? '没有需要处理的问题。' : `需要处理（${actionable.length}）`)
  for (const finding of actionable) {
    lines.push(`  [${finding.level}] ${finding.entry !== undefined ? `${finding.entry} ` : ''}${finding.code} — ${finding.message}`)
  }
  const flagged = Object.entries(report.quarantine.items).filter(([, item]) => item.status !== 'healthy')
  lines.push('', `熔断记账（只记录，不禁用）${flagged.length === 0 ? '：全部健康' : ''}`)
  for (const [id, item] of flagged) lines.push(`  ${id} → ${item.status}（连续 ${item.streak} 轮，${item.lastReason ?? '?'}）`)
  const idle = report.entries.filter((row) => row.channel === 'none' && row.enabled !== true).map((row) => row.id)
  if (idle.length > 0) lines.push('', `闲置（已登记未装配）：${idle.join('、')}`)
  const suppressed = report.findings.filter((finding) => finding.code === 'tier-suppressed')
  if (suppressed.length > 0) lines.push('', `patch 层压制（非越级）：${suppressed.map((finding) => finding.entry).join('、')}`)
  const tierIssues = report.findings.filter((finding) => finding.code === 'tier-order' || finding.code === 'tier-violation' || finding.code === 'tier-absent')
  const tierUnchecked = report.findings.filter((finding) => finding.code === 'tier-order-uncheckable')
  const tierNote = tierIssues.length > 0
    ? ` · ${tierIssues.length} 项待处理`
    : (tierUnchecked.length > 0 ? ` · 顺序检查未生效（${tierUnchecked.length} 项无法判定）` : ' · 分级完好')
  lines.push('', `权限分级：监管层 2 员受执行器保护（拒绝卸载）${tierNote}`)
  if (report.quarantine.changes.length > 0) lines.push('', `本轮状态变化：${report.quarantine.changes.join('；')}`)
  return lines.join('\n')
}
