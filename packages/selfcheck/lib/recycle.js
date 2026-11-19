/**
 * dsh-selfcheck —— 回收自己的告警报告（**只处理自己写的那一个文件**）。
 *
 * 与 dsh-gc 的 recycle 同源同思路（优先系统回收站、失败兜底删除），但本包刻意自带一份：
 * selfcheck 的定位是“零依赖、只报告”，它不该为了删自己写的一个文件去依赖别的包。
 * 边界也因此非常窄：本模块只被用来回收 `selfcheck-ALERT.md`，不碰任何别的路径。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'

/** PowerShell 单引号字面量转义。 */
function psQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

/** 可用 shell（仅 Windows 具备回收站能力）。 */
function shells() {
  return process.platform === 'win32' ? ['pwsh', 'powershell'] : []
}

/**
 * 回收一个文件。
 *
 * @param {string} path 目标文件
 * @param {{dryRun?: boolean}} [options] 选项
 * @returns {{ok: boolean, mode: string, detail?: string}} mode: absent | dry-run | recycle-bin | deleted | failed
 */
export function recycleFile(path, options = {}) {
  if (!existsSync(path)) return { ok: true, mode: 'absent' }
  if (options.dryRun === true) return { ok: true, mode: 'dry-run' }

  let lastError = null
  for (const shell of shells()) {
    try {
      execFileSync(
        shell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(${psQuote(path)},'OnlyErrorDialogs','SendToRecycleBin')`,
        ],
        { stdio: 'ignore', timeout: 20000, windowsHide: true },
      )
      if (!existsSync(path)) return { ok: true, mode: 'recycle-bin' }
      lastError = `${shell} 已执行但文件仍在`
    } catch (error) {
      lastError = error?.message ?? String(error)
    }
  }

  try {
    rmSync(path, { force: true })
    return { ok: true, mode: 'deleted', ...(lastError === null ? {} : { detail: lastError }) }
  } catch (error) {
    return { ok: false, mode: 'failed', detail: error?.message ?? String(error) }
  }
}
