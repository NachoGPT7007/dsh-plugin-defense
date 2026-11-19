/**
 * 故障样本：声明一个在本环境不存在的服务依赖。
 *
 * cordis 的语义是：服务不存在时 apply 永远不会被调用。不抛错、不打日志，
 * 而 loader entry 与 fiber 状态都可以是正常的 —— 这正是本仓库要处理的
 * 「静默失效」。用它验证探针能否在没有异常信号的情况下发现问题。
 */
export const name = 'broken-plugin'

/** 这个服务在任何标准 DSH 环境里都不存在。 */
export const inject = ['aServiceThatNeverExists']

export function apply(ctx) {
  // 永远执行不到这里。这是重点，不是缺陷。
  ctx.logger.info('broken-plugin apply 被调用了 —— 说明注入语义与预期不符')
}
