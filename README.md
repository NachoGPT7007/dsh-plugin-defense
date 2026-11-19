# dsh-plugin-defense

**DSH 插件故障默认是静默的。**

DSH 本体升级后，一个插件可能处于这样的状态：`--dump-config` 里它在，loader entry 显示 `active`，fiber 状态正常，界面没有报错——**但它的功能完全没生效**。

成因是 cordis 的注入语义：`ctx.inject(['某个已移除的服务'], cb)` 在服务不存在时**回调永远不会执行**。不抛错、不打日志、不产生任何信号。依赖这一服务的设置卡片、面板、工具就凭空消失了，而所有能观测到的状态字段都还是绿的。

这套包处理这一类故障：**发现了、隔离掉、保命启动**。它不试图修复 DSH 本体，只在插件层与宿主之间加一层可观测的防御。

---

## 五个包

| 包 | 角色 | 一句话 |
|---|---|---|
| [`supervisor`](./packages/supervisor) | 脑 | 只读巡检本地插件清单：期望状态 vs 实际装配，熔断记账。不自己装载任何东西。 |
| [`injector`](./packages/injector) | 手 | 运行时注入本地插件包（junction + loader.create），热重载、卸载即净、安全模式感知。 |
| [`selfcheck`](./packages/selfcheck) | 启动自检 | 用完即走：启动跑一轮，干净就退场，有异常才常驻。检出 profile 孤儿写锁这类「形成时完全静默」的隐患。 |
| [`protocol-layer`](./packages/protocol-layer) | 兼容层 | DSH 改签或移除对外服务协议时，在运行时把旧协议重建为兼容面，第三方插件不用改一行。 |
| [`safe-mode`](./safe-mode) | 保命 | 按当前装配生成 overlay，一键冻结增强插件、只留最小可用集。纯静态 `disabled: true`，可审计、零求值风险。 |

它们是同一套防御的不同层：`selfcheck` 管启动时、`supervisor` 管运行中、`injector` 管执行、`protocol-layer` 管兼容、`safe-mode` 管兜底。

---

## 一条贯穿的设计原则：探针不信状态字段

`selfcheck` 检出 profile 孤儿写锁的方式，不是去读锁文件里写的那个 pid，而是用 `process.kill(pid, 0)` 问系统「这个进程还活着吗」。锁文件说有人在写，探针说那个人已经不在了——**以探针为准**。

`supervisor` 的初版犯过反方向的错：它拿 `fiber.state === 'active'` 当健康判据。可「服务不存在导致回调没跑」的插件，fiber 状态恰恰就是 active。所有字段都是绿的，故障却已经发生。

所以这套包的共同前提是：**状态字段只描述「它以为的样子」，探针才描述「实际的样子」**。判断健康要看后者。

---

## 快速开始

每个包都依赖 DSH 本体，没有独立运行形态。以 `supervisor` 为例：

```yaml
# profile 的 cordis.patch.yml
- id: dsh-local-supervisor
  config:
    root: '/path/to/dsh-local'
    stateDir: '/path/to/state'
```

清单文件 `local-plugins.json` 是期望状态真源，巡检结果写 `stateDir`，两者分离。

安全模式不需要常驻：

```bash
# 按当前装配生成 overlay（official = 只留官方本体；repair = 额外保留修复入口）
node safe-mode/gen-safe-mode.mjs --profile web --preset official --out safe-mode.yml

# 启动
dsh --profile web --patch ./safe-mode.yml
```

`Ctrl+C` 退出，下次普通启动即回到完整模式——overlay 不参与正常装配。

---

## 已知边界

- **只支持特定 DSH 版本区间。** `protocol-layer` 的九条规则对应 DSH 0.1.6 → 0.2.x 的具体变更，换个版本可能无事可做。其余三个包依赖 loader / registry / fiber，宿主大改就可能失效。
- **抓不到「服务存在但行为错」。** 探针能发现「声明的依赖不存在」，发现不了「依赖在、但插件内部逻辑写错了」。后者需要插件自报健康，不在本套范围。
- **`injector` 是 fork。** 核心实现来自 [yjh051108/dsh-super-injector](https://github.com/yjh051108/dsh-super-injector)（BSD-3-Clause），本仓库为独立演进分支，来源与修改见该包 README 与 LICENSE。
- **运行态验证有限。** 各包的验证记录见各自的 `CHANGELOG.md` 与 `docs/`。`safe-mode` 的覆盖由 dry-run 层面核验，完整重启验证请按 [`safe-mode/VERIFICATION.md`](./safe-mode/VERIFICATION.md) 自行执行。

---

## 维护状态

**按现状发布，不承诺跟进新版本。** DSH 演进快，这套包跟着它走需要持续的工时。如果你在某个版本上跑通了，fork 它、改它、用它，不必等这里更新。

Issue 关闭，讨论请用 Discussions。缺陷请附 DSH 版本、Node 版本与 `--dump-config` 的相关片段。

---

## 许可

各包许可见包内 `LICENSE`：

- `supervisor` / `selfcheck` / `protocol-layer` / `safe-mode` — MIT
- `injector` — BSD-3-Clause（继承上游，修改部分另注）
