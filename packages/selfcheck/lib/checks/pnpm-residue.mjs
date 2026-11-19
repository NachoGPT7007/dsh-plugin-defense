/**
 * 检查项：pnpm 事务残留（大类：残留类）
 *
 * pnpm 在 profile 目录里做原子写时会先落临时文件再 rename；进程被中断就留下
 * 孤儿临时文件。它们**不阻塞**后续操作（pnpm 会重新生成），但会一直堆在
 * profile 根目录里，属于"看得见的债务"——本检查项只做清点与提示。
 *
 * 只读：只 stat / readdir，不删除任何文件。
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const id = 'pnpm-residue'
export const label = '残留类'
export const description = 'pnpm 中断留下的临时文件（.pnpm-lock.yaml.*.tmp、_tmp_*）'

/** 单个 profile 最多列出几条，超出只报总数（反噪音）。 */
const MAX_LISTED = 5

/**
 * 是否算 pnpm 事务残留。两种实际形态：
 *   · `.pnpm-lock.yaml.<pid>.<uuid>.tmp`  —— 锁文件原子写的中间产物
 *   · `_tmp_<pid>_<hex>`                  —— 通用原子写临时文件（两段式，注意中间的下划线）
 */
function isResidue(name) {
  return /^\.pnpm-lock\.yaml\..*\.tmp$/.test(name) || /^_tmp_\d+_[0-9a-f]+$/i.test(name)
}

/**
 * 清点每个 profile 根目录下的 pnpm 临时残留。
 *
 * @param {{pluginsRoot: string}} context 自检上下文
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

    const profileDir = join(root, entry.name)
    let files
    try {
      files = readdirSync(profileDir, { withFileTypes: true })
    } catch {
      continue // 单个 profile 读不了就跳过，不影响其他 profile
    }

    const residue = []
    let bytes = 0
    for (const file of files) {
      if (file.isFile() !== true || !isResidue(file.name)) continue
      const path = join(profileDir, file.name)
      let size = 0
      try {
        size = statSync(path).size
      } catch {
        size = 0
      }
      residue.push({ name: file.name, size })
      bytes += size
    }

    if (residue.length === 0) continue

    const listed = residue
      .slice(0, MAX_LISTED)
      .map((item) => `${item.name}（${item.size} B）`)
      .join('、')
    const rest = residue.length > MAX_LISTED ? `，另有 ${residue.length - MAX_LISTED} 个` : ''

    findings.push({
      level: 'info',
      check: id,
      code: 'pnpm-residue',
      target: profileDir,
      message: `profile「${entry.name}」有 ${residue.length} 个 pnpm 临时残留（合计 ${bytes} B）：${listed}${rest}`,
      hint: '不阻塞安装/更新，可择机手工删除；反复出现说明有进程在安装中途被中断。',
    })
  }

  return findings
}
