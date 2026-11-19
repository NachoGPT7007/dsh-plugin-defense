/**
 * 检查项：profile 写锁（大类：锁类）
 *
 * 背景 —— 这是本包诞生的原因：
 *   dsh 用 `<profile>/package.json.lock` 作为跨进程写锁（dsh-atomic-write 的
 *   withFileLock），锁文件的内容就是持锁进程的 PID。它的实现刻意**不接管**
 *   已存在的锁，源码注释写明：
 *
 *     "The contender never removes an existing lock because file age cannot
 *      prove that its owner stopped; orphan recovery is an operator action."
 *
 *   所以持锁进程一旦被强杀、取消或异常退出（`finally` 里的解锁没跑到），
 *   锁就永久残留；此后该 profile 上**所有**安装 / 更新 / 卸载都会先空等
 *   120 秒（`lockWaitMs: 12e4`），再以
 *   `atomic-write: timed out waiting for the writer lock at ...` 失败。
 *
 * 本检查项只做一件事：读锁里的 PID，探一次存活，判断它是不是孤儿。
 * **不删除、不接管、不写入任何文件** —— 这是与本体"只读"定位的硬约束。
 *
 * 实测样本（2026-09）：profiles/web/package.json.lock 内容 "17428"，
 * 该进程已不存在，导致 @changfenhuang/dsh-genui 连续三次安装失败。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const id = 'profile-lock'
export const label = '锁类'
export const description = 'profile 写锁（package.json.lock）：孤儿锁会阻塞该 profile 的全部安装/更新'

/**
 * 扫描每个 profile 的写锁文件并判定持有者状态。
 *
 * @param {{pluginsRoot: string, pidAlive: (pid: number) => boolean}} context 自检上下文
 * @returns {Array<object>} finding 列表（只读，永不抛出）
 */
export function detect(context) {
  const findings = []
  const root = context?.pluginsRoot
  if (typeof root !== 'string' || root === '' || !existsSync(root)) return findings

  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    findings.push({
      level: 'warn',
      check: id,
      code: 'profiles-unreadable',
      target: root,
      message: `profile 根目录不可读：${error?.message ?? error}`,
    })
    return findings
  }

  for (const entry of entries) {
    if (entry.isDirectory() !== true) continue

    const lockPath = join(root, entry.name, 'package.json.lock')
    if (!existsSync(lockPath)) continue

    let raw
    let mtime
    try {
      raw = readFileSync(lockPath, 'utf8')
      mtime = statSync(lockPath).mtime
    } catch (error) {
      findings.push({
        level: 'warn',
        check: id,
        code: 'lock-unreadable',
        target: lockPath,
        message: `锁文件不可读：${error?.message ?? error}`,
      })
      continue
    }

    const text = String(raw).trim()
    const pid = /^\d+$/.test(text) ? Number(text) : Number.NaN
    const since = mtime instanceof Date && !Number.isNaN(mtime.getTime()) ? mtime.toISOString() : '未知'
    const profile = entry.name

    // 锁内容损坏：无法判定持有者，只能提示人工确认。
    if (!Number.isInteger(pid) || pid <= 0) {
      findings.push({
        level: 'warn',
        check: id,
        code: 'lock-malformed',
        target: lockPath,
        message: `profile「${profile}」的写锁内容不是进程号（读到 ${JSON.stringify(text.slice(0, 40))}，挂锁于 ${since}）—— 无法判断持有者是否存活`,
        hint: '确认没有正在进行的安装/更新后删除该锁文件即可恢复。',
      })
      continue
    }

    // 持有者存活：正常状态，仅作提示。
    if (typeof context.pidAlive === 'function' && context.pidAlive(pid)) {
      findings.push({
        level: 'info',
        check: id,
        code: 'lock-held',
        target: lockPath,
        message: `profile「${profile}」的写锁由存活进程 ${pid} 持有（挂锁于 ${since}）—— 正常，安装/更新进行中属预期`,
      })
      continue
    }

    // 孤儿锁：本次要抓的核心问题。
    findings.push({
      level: 'error',
      check: id,
      code: 'lock-orphan',
      target: lockPath,
      message: `profile「${profile}」存在孤儿写锁：锁记录的进程 ${pid} 已不存在（挂锁于 ${since}）—— 该 profile 的全部安装/更新/卸载都会先空等 120 秒再失败`,
      hint: `确认没有正在进行的安装后，删除 ${lockPath}（孤儿锁的清理是人工动作，dsh 设计上不会自动接管）。`,
    })
  }

  return findings
}
