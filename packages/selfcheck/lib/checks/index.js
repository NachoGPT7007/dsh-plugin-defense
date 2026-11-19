/**
 * 检查项注册表 —— 本体只认这个数组，不认具体检查逻辑。
 *
 * 扩展方式：新增 `checks/<类别>.mjs`，在这里 import 并加进 CHECKS。
 * 本体（lib/index.js）一行都不用改。
 *
 * 检查项契约（每个模块必须导出）：
 *   · id          —— 稳定标识（用于 finding.code 前缀与排查）
 *   · label       —— 人类可读的大类名
 *   · description —— 一句话说明这检查什么
 *   · detect(context) → Finding[]   —— 纯读，不得写任何文件
 *
 * Finding 结构：
 *   { level: 'error'|'warn'|'info', check, code, target?, message, hint? }
 *
 * 约束（与本体定位一致）：
 *   · detect 必须是**只读**的 —— 不许删锁、不许改 profile、不许联网；
 *   · detect 必须是**防御性**的 —— 任何异常自己吞掉或转成 warn，不得抛出；
 *   · 不依赖任何第三方包，只用 node 内建模块。
 */

import * as profileLock from './profile-lock.mjs'
import * as pnpmResidue from './pnpm-residue.mjs'
import * as vaultDrift from './vault-drift.mjs'
import * as memoryRetention from './memory-retention.mjs'

export const CHECKS = [profileLock, pnpmResidue, vaultDrift, memoryRetention]
