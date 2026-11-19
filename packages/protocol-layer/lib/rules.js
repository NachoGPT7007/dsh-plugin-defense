/**
 * dsh-protocol-layer —— 规则表（批次 1）
 *
 * 每条规则 = 一条**断裂面**。规则只描述四件事：
 *   probe(caps)         该断裂面在本体当前状态下是否存在（判定依据是**能力**，不是版本号）
 *   yieldWhen(layer,caps) 何时让位（本体已自带该面 → 协议层不接管）
 *   bridge(layer,caps)  补面（仍复用 ProtocolLayer 的既有实现方法）
 *   verify(layer,caps)  自检（消费方确实拿得到）
 *
 * 设计约束（与方案 §5.B 一致）：
 *   · 本文件**不 import 任何 DSH 包**（含 index.js），避免循环依赖；
 *   · 规则体只调用 layer 上已存在的方法 —— 因此「规则路径」与「legacy 路径」行为等价；
 *   · owner 不属于本层的规则（补丁层职责）只登记、不执行。
 *
 * @module dsh-protocol-layer/rules
 */

/** 包装组方法名（与 index.js 的 WRAPPED_METHODS 必须一致）。 */
export const WRAPPED = ['describe', 'mutate', 'update', 'replace']

/** 协议层负责的断裂面规则（按执行顺序）。 */
export const RULES = [
  // ── P1：settingsScope 服务 ────────────────────────────────
  {
    id: 'settings-scope-service',
    protocol: 'P1',
    title: 'settingsScope 服务重建（宿主侧）',
    owner: 'protocol-layer',
    /** 失效形态：服务不存在 ⇒ ctx.inject(['settingsScope']) 的回调**永不执行**（静默跳过） */
    failure: 'silent-skip',
    probe: (caps) => caps.services.settingsScope === false,
    yieldWhen: (_layer, caps) => caps.services.settingsScope === true,
    bridge: (layer) => layer.provideSettingsScope(),
    verify: (layer) => Boolean(layer.settingsScopeDispose),
    evidence: ['settingsScope.provided'],
  },

  // ── P2：settings.register ─────────────────────────────────
  {
    id: 'settings-register-method',
    protocol: 'P2',
    title: 'settings.register(ns, schema, options) → scope{get, watch}',
    owner: 'protocol-layer',
    /**
     * 失效形态：方法缺失但服务在 ⇒ 回调内调用即抛 TypeError ⇒ fiber FAILED（entry 仍显示 active）
     *
     * probe 判据必须是「**本体是否自带**」而不是「方法是否存在」：
     * 热重载后上一代协议层的垫片仍挂在 settings 实例上（实例自有属性），
     * 若按「存在即跳过」判定，本代就永远不再接管，`bridgedMethods` 会缺失这四个方法。
     * 与 legacy 的 `isFn(existing) && !isInstanceOwn` 让位逻辑一致。
     */
    failure: 'hard-fail',
    probe: (caps) => caps.settingsMethods.register?.origin !== '本体自带',
    yieldWhen: (_layer, caps) => caps.settingsMethods.register?.origin === '本体自带',
    bridge: (layer) => layer.bridgeSettingsMethod('register', layer.bridgeImpls().register),
    verify: (layer) => layer.stats.bridgedMethods.includes('register'),
    evidence: ['settings.bridgedMethods'],
  },

  // ── P3：settings.installSection ───────────────────────────
  {
    id: 'settings-install-section-method',
    protocol: 'P3',
    title: 'settings.installSection(ownerCtx, ns, schema, value, options)',
    owner: 'protocol-layer',
    failure: 'hard-fail',
    probe: (caps) => caps.settingsMethods.installSection?.origin !== '本体自带',
    yieldWhen: (_layer, caps) => caps.settingsMethods.installSection?.origin === '本体自带',
    bridge: (layer) => layer.bridgeSettingsMethod('installSection', layer.bridgeImpls().installSection),
    verify: (layer) => layer.stats.bridgedMethods.includes('installSection'),
    evidence: ['settings.bridgedMethods'],
  },

  // ── P4：settings.get(ns) ──────────────────────────────────
  {
    id: 'settings-get-method',
    protocol: 'P4',
    title: 'settings.get(ns)',
    owner: 'protocol-layer',
    failure: 'hard-fail',
    probe: (caps) => caps.settingsMethods.get?.origin !== '本体自带',
    yieldWhen: (_layer, caps) => caps.settingsMethods.get?.origin === '本体自带',
    bridge: (layer) => layer.bridgeSettingsMethod('get', layer.bridgeImpls().get),
    verify: (layer) => layer.stats.bridgedMethods.includes('get'),
    evidence: ['settings.bridgedMethods'],
  },

  // ── P5：settings.set(ns, value) ───────────────────────────
  {
    id: 'settings-set-method',
    protocol: 'P5',
    title: 'settings.set(ns, value)',
    owner: 'protocol-layer',
    failure: 'hard-fail',
    probe: (caps) => caps.settingsMethods.set?.origin !== '本体自带',
    yieldWhen: (_layer, caps) => caps.settingsMethods.set?.origin === '本体自带',
    bridge: (layer) => layer.bridgeSettingsMethod('set', layer.bridgeImpls().set),
    verify: (layer) => layer.stats.bridgedMethods.includes('set'),
    evidence: ['settings.bridgedMethods'],
  },

  // ── P6-merge：官方视图合并（包装组）───────────────────────
  // 说明：方案附录 B 的 P6 指 `settings.revision` / `namespaces` 属性面（尚未实现）；
  // 这里登记的是**已实现**的包装组（describe / mutate / update / replace），
  // 它让协议层代管的命名空间在官方设置页可见 —— 迁移中必须保持行为不变。
  {
    id: 'settings-view-merge',
    protocol: 'P6-merge',
    title: '官方 describe/mutate/update/replace 包装（代管 ns 合并 / 写路径分流）',
    owner: 'protocol-layer',
    failure: 'feature-loss',
    probe: (caps) => WRAPPED.every((method) => caps.settingsMethods[method]?.present === true),
    yieldWhen: () => false,
    bridge: (layer) => {
      const impls = layer.bridgeImpls()
      return WRAPPED.map((method) => layer.bridgeSettingsMethod(method, impls[method]))
    },
    verify: (layer) => WRAPPED.every((method) => layer.stats.wrappedMethods.includes(method)),
    evidence: ['settings.wrappedMethods'],
  },

  // ── P6-attr：属性面（未实现 · 仅登记暴露面）────────────────
  {
    id: 'settings-attribute-face',
    protocol: 'P6',
    title: 'settings.revision / settings.namespaces 属性面',
    owner: 'protocol-layer',
    failure: 'silent-degrade',
    /** 当前无实现 ⇒ 仅当本体也没有、且确有消费者时才需补（批次 2） */
    probe: (caps) => caps.settingsMethods.revision?.present !== true || caps.settingsMethods.namespaces?.present !== true,
    yieldWhen: () => true,
    bridge: () => ({ implemented: false }),
    verify: () => true,
    evidence: ['settings.attributeFace'],
    /**
     * 批次 2 复核结论：**无真实消费者 → 暂不实现**。
     * 批次 0 普查命中的 9 处「settings.revision」全部在 `dsh-llm-verifier`，
     * 逐行核对后确认是插件自身 state 结构的字段：
     *   · `at.settings.revision` / `loaded.settings.revision` —— `settings` 是该插件
     *     state 里的一个 descriptor（来自 `remote.settings.describe()`），并非 ctx.settings；
     *   · `s.value.namespaces.find(...)` —— describe 结果里的 namespaces 数组，
     *     该面由 P6-merge 的 describe 包装提供。
     * 因此「settings.revision / settings.namespaces 属性面」是正则普查的误报，
     * 实现它只会给协议层加一条无人调用的垫片。
     */
    pending: '批次 2 复核：无真实消费者（批次 0 命中为误报），暂不实现',
  },

  // ── P8 / P9：不属本层宿主侧，仅登记 ───────────────────────
  {
    id: 'slots-chain-to-list',
    protocol: 'P8',
    title: '客户端 slot kind chain → list',
    owner: 'client-half',
    failure: 'client-half-fail',
    probe: (caps) => caps.slots?.requiresId === true,
    yieldWhen: () => true,
    bridge: () => ({ implemented: false }),
    verify: () => true,
    evidence: ['slots'],
    pending: '批次 2：客户端半边 lib/client.js 已实现 slots.register 包装（旧 chain 语义注册遇 list 槽自动补 id 重试）；端到端验收（dsh-univer-office 实际恢复）需在批次 4 隔离副本中核实装配顺序 —— 若本层晚于目标插件装配，包装来不及生效',
  },
  {
    id: 'removed-package-reference',
    protocol: 'P9',
    title: '已从本体移除的包引用（如 dsh-workflow-worker-thread）',
    owner: 'patch-layer',
    failure: 'build-or-load-fail',
    probe: () => false,
    yieldWhen: () => true,
    bridge: () => ({ implemented: false }),
    verify: () => true,
    evidence: [],
    pending: '归 dsh-optimized-package（明确不做）',
  },
]

/** 规则统计摘要（供 status.json / 诊断输出）。 */
export function summarizeRules(results) {
  const by = (action) => results.filter((r) => r.action === action).map((r) => r.id)
  return {
    total: RULES.length,
    bridged: by('bridged'),
    yielded: by('yield'),
    skipped: by('skip'),
    delegated: results.filter((r) => r.action === 'delegated').map((r) => r.id),
    pending: RULES.filter((r) => r.pending).map((r) => r.id),
    failed: results.filter((r) => r.action === 'error' || r.action === 'bridge-unverified').map((r) => r.id),
  }
}
