/**
 * 检查项：记忆库备份一致性（大类：记忆库类）
 *
 * 背景 —— v4 计划阶段 1-3（2026-10-24，ZCode 按微内核扩展点新增）：
 *   记忆库唯一活库在 `<DSH_HOME>/memory-vault`，E 盘有一份单向备份副本
 *   （`E:\DeepSeek Harness Workspace\vault-backups\memory-vault`，由
 *   sync-vault.sh 以 rsync -a -u 只增不删地维护，桌面「同步记忆库.cmd」触发）。
 *   备份是活库的唯一异地副本，它缺失或落后时用户无从感知 —— 本检查项让这件事
 *   在每次启动时"看一眼"就可见，符合本体「不做常驻轮询」的定位。
 *
 *   已知事实（2026-10-14 定调）：Windows 侧 `.dsh` 库已冻结（两端各自本地），
 *   因此 win32 平台默认跳过比对、只记 info —— 避免救急启动 3080 时产生误报。
 *
 * 本检查项只做一件事：数两边 *.md 卡片数并比对。
 * **不删除、不写入、不联网** —— 只读硬约束与本体一致。
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const id = 'vault-drift'
export const label = '记忆库类'
export const description = '记忆库活库 vs E 盘备份副本的卡片数一致性（备份缺失/落后/超前一眼可见）'

/** 活库路径：显式注入优先，否则 DSH_HOME，再退已知默认。 */
function resolveLiveVault() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh-web-lab')
  return join(home, 'memory-vault')
}

/**
 * 备份副本路径。优先读 DSH_VAULT_BACKUP —— 备份放哪台机器、哪个盘都随部署走，
 * 不该写死在代码里。未设置时回落到下面这份示例默认值（原作者机器的布局），
 * 换成你自己的路径请直接设环境变量，不要改这份文件。
 */
function resolveBackup() {
  const configured = process.env.DSH_VAULT_BACKUP
  if (typeof configured === 'string' && configured !== '') return configured
  return process.platform === 'win32'
    ? 'E:\\DeepSeek Harness Workspace\\vault-backups\\memory-vault'
    : '/mnt/e/DeepSeek Harness Workspace/vault-backups/memory-vault'
}

/**
 * 递归数 *.md 卡片并取最新 mtime。防御性：任何异常转 null。
 * @param {string} dir
 * @returns {{cards: number, latest: number} | null}
 */
function survey(dir) {
  if (typeof dir !== 'string' || dir === '' || !existsSync(dir)) return null
  let cards = 0
  let latest = 0
  try {
    const walk = (current) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name)
        if (entry.isDirectory()) {
          walk(full)
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          cards += 1
          try {
            latest = Math.max(latest, statSync(full).mtimeMs)
          } catch { /* 单卡 mtime 读不到不影响计数 */ }
        }
      }
    }
    walk(dir)
  } catch {
    return null
  }
  return { cards, latest }
}

/**
 * @param {{vaultPath?: string, backupPath?: string}} context 自检上下文（路径可注入供自测）
 * @returns {Array<object>} finding 列表（只读，永不抛出）
 */
export function detect(context) {
  const findings = []

  // win32 默认跳过：win 侧 .dsh 库已冻结（10-14 定调「两端各自本地」），
  // 与面向 WSL 活库的 E 备份比对只会产生误报。显式注入路径时仍照常比对（供自测）。
  if (process.platform === 'win32' && context?.vaultPath === undefined) {
    findings.push({
      level: 'info',
      check: id,
      code: 'vault-frozen-side',
      message: 'win32 平台：本侧记忆库已冻结（10-14 定调两端各自本地），跳过备份一致性比对',
    })
    return findings
  }

  const live = survey(context?.vaultPath ?? resolveLiveVault())
  const backup = survey(context?.backupPath ?? resolveBackup())

  if (live === null) {
    findings.push({
      level: 'error',
      check: id,
      code: 'vault-live-missing',
      message: '记忆库活库不可读（不存在或遍历失败）—— autoCapture/autoRecall 都将失效，请立即排查',
    })
    return findings
  }

  if (backup === null) {
    findings.push({
      level: 'warn',
      check: id,
      code: 'vault-backup-missing',
      message: `E 盘备份副本不存在（活库 ${live.cards} 张无异地副本）—— 活库是唯一正本，损坏即全部丢失`,
      hint: '双击桌面「同步记忆库.cmd」或 WSL 内执行 ~/.dsh-web-lab/sync-vault.sh 生成首份副本。',
    })
    return findings
  }

  if (backup.cards === live.cards) {
    findings.push({
      level: 'info',
      check: id,
      code: 'vault-backup-current',
      message: `E 盘备份与活库一致（${live.cards} 张）—— 正常`,
    })
    return findings
  }

  const gap = live.cards - backup.cards
  if (gap > 0) {
    const level = gap >= 20 ? 'warn' : 'info'
    findings.push({
      level,
      check: id,
      code: 'vault-backup-stale',
      message: `E 盘备份落后活库 ${gap} 张（副本 ${backup.cards} / 活库 ${live.cards}）${gap >= 20 ? '—— 落后偏多，建议尽快同步' : ''}`,
      hint: '双击桌面「同步记忆库.cmd」即可追平（rsync 只增不删）。',
    })
  } else {
    findings.push({
      level: 'warn',
      check: id,
      code: 'vault-backup-ahead',
      message: `E 盘备份比活库多 ${-gap} 张（副本 ${backup.cards} / 活库 ${live.cards}）—— 违反「只增不删」预期，活库可能被误删/误清，请人工确认`,
    })
  }
  return findings
}
