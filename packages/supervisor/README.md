# dsh-local-supervisor

DSH 本地插件主目录（`E:\dsh-local`）的**监督者（脑）**。只做两件事：**清单管理**与**故障隔离**。

- **脑，不是手**：装载 / 热重载 / 卸载交给执行器 `dsh-super-injector`；本插件不实现装载。
- **零依赖、零构建**：除 Node 内建模块外不 import 任何东西，也不 import 任何本地包
  —— 清单损坏或执行器缺席时降级为空清单继续运行，**不连坐**。
  工具注册刻意不走 `defineTool`：`ctx.tools.register()` 只要求 `name` + `output{schema,render}`，
  因此无需引入 `@deepseek-ai/dsh-tools`，也就不需要包内 junction。
- **不写期望**：`local-plugins.json` 是唯一的期望状态真源；本插件只读它，
  产出写 `.state\`。巡检失败不会改写清单。

## 当前阶段：step-6 —— 只读巡检 + 准入门禁 + 熔断记账 + 自动看守 + 层级核验

**不做**：不装载、不改装配通道、不写清单、不卸载任何条目。

**唯一例外 —— 自动看守（`autoGuard`）**：当「清单期望启用 + 在 loader 中 + fiber 非 active + 熔断 streak ≥ 2」
（阈值 2026-09-20 由 2 轮上调为 **3 轮**）时，向 profile 的 `cordis.patch.yml` **追加**一条 `disabled: true`。
写入前会先产出 `auto-guard-pending` 告警留痕。它**只 disable、不卸载**：
fiber / junction / registry 全部原地保留，恢复 = 删除该条目后重启。单轮上限 3 个，条目内带 `auto-guard` 注释。
这是**有意设计**（见 `CHANGELOG.md` 第六轮），不是只读巡检之外的意外行为。

### 1. 巡检（READONLY）

| 检查项 | 说明 |
|---|---|
| 清单可读性 | 解析失败即降级为空清单 + 告警（不得崩溃） |
| 路径存在性 | `legacyPath` 是否真实存在 |
| 包名一致性 | 清单 `name` vs 磁盘 `package.json` 的 `name` |
| 装配一致性 | 清单 `enabled` + `channel` vs loader entry / fiber 状态 |
| 悬空引用 | injector `registry.json` 中指向不存在目录的记录 |
| 日志膨胀 | `super-injector/self-heal.log` 是否超过阈值 |
| 清单自检 | 重复 id；**归属自检**：外部包名混入 `entries` → `external-in-scope` 告警 |
| 家族一致性 | 同一发布线的附属包版本应一致；偏离 → `family-version-drift`（按 `externalFamilies[].members` 与 `line` 比对） |
| patch 残留 | 条目期望启用、却在 `profile/cordis.patch.yml` 里仍 `disabled: true` → `patch-stale-disabled`（重启可能不自装配）。**实测已抓到真实案例**：`dev_uninject_plugin` 写 disabled，而 `dev_inject_plugin` 重装时不清理它 |
| **治理覆盖面** | 治理层只覆盖 `policy.profileDir` 指定的 profile；**其它 profile** 一出现本地装配（`link:` / `@dsh-external/` / 受管包名）即 `profile-uncovered-local` 告警（那里的插件**无人监督**）。2026-09-20 实测 desktop / headless 均无本地装配，故不引入多 profile 引擎，只做**边界可见化** |
| **自动看守** | 见上文「唯一例外」—— 唯一会**写** profile 的检查项（只 disable，不卸载） |

通道决定判据：`link`/`inject` 看 loader，`copy` 看安装目标，`none` 只登记 ——
用 loader 有无去判 `copy`/`none` 必然误报。

### 2. 准入门禁（ADMISSION，只计算不执行）

每条目输出 `admission: { allowed, deniedBy, warnedBy, checks }`。硬项不通过即拒绝：

- 目标路径已登记，且位于主目录内（防 `..` 逃逸）
- 源目录存在、条目非悬空
- `channel` / `kind` 合法
- `package.json` 可解析、包名一致、入口文件存在（`preset` 免检入口）
- 版本区间（DSH / Node）—— 默认**非硬项**：`enforceVersionRange=false` 时只告警不拦截

> 版本比较为简化实现（预发布段按字符串比较，`alpha.10` 会排在 `alpha.2` 之前）。
> 对"只报告不拦截"够用；若将来要真拦截，须换成完整 semver。
> 无法解析的区间（如 `^0.1.0`）返回"无法判定"，**不当作通过**。

### 3. 熔断记账（只记账，不禁用）

连续 `quarantineAfter` 轮（默认 3）存在 warn/error 发现 → `quarantined`。
`streak` 达阈值后**封顶**，否则永不稳定的计数会让报告每轮都判定"有变化"。
台账写 `.state\quarantine.json`；本阶段**不对任何条目执行禁用**。

## 工具面

| 工具 | 输出 |
|---|---|
| `local_doctor` | 巡检摘要 + 需要处理的问题 + 熔断记账 + 闲置条目 + 环境债务 |
| `local_list` | 全条目对照表：期望（启用/通道）vs 当前（装配/准入/熔断） |
| `local_apply` | **按清单重装一个条目**：元插件做准入判定，实际动作交给执行器。`channel=inject` 走「卸下→装回」（`dev_uninject_plugin` / `dev_inject_plugin`）；`channel=link` 走「**校验 profile 真源 + junction 自愈 + 报告**」——校验 `dependencies` 的 `link:` 与 `dsh.profile.bundles` 两处是否与清单一致，跑一次 `dev_heal_links`，**不自动改写** profile 装配真源（差异以人工修正指令形式报告）。`copy` / `none` 与 `critical` 条目仍拒绝；拒绝越界并在清单中复核条目（不用巡检快照放行） |
| `local_executor` | **root 管辖执行器**：`status`（在位 / 纤维 / 保护标记）· `reload`（重载它）· `restore`（它整个缺席时兜底补 junction + `loader.create`） |

## 配置

```js
config: {
  enabled: true,
  root: '/path/to/dsh-local',      // Windows 示例：E:\dsh-local；WSL 示例：~/dsh-local
  manifestPath: '',            // 缺省 = <root>\local-plugins.json
  stateDir: '',                // 缺省 = <root>\.state
  injectorStateDir: '',        // 缺省 = $DSH_HOME\super-injector
  intervalMs: 30000,
  logBloatBytes: 1048576,
  quarantineAfter: 3,
  enforceVersionRange: false,  // true = 版本区间升级为硬门禁
}
```

## 自测

```powershell
cd E:\dsh-local\packages\dsh-local-supervisor
node --check lib/index.js
node scripts/selftest.mjs      # 版本区间断言 + 真实清单逐条准入门禁
```

## 体积与启动开销（实测）

| 文件 | 体积 | 说明 |
|---|---|---|
| `lib/index.js` | 31.75 KB（640 行） | 启动路径上的全部代码 |
| `lib/render.js` | 3.68 KB（48 行） | 工具文本渲染，**按需 `import()`**，不进启动解析 |
| `lib/executor.js` | 8.58 KB（181 行） | 执行桥 + 监管层管辖动作，**按需 `import()`**，不进启动解析 |

实测（本机 Node 24.19.0）：

| 项 | 耗时 |
|---|---|
| 模块首次解析 + 执行 | 10.05 ms —— 绝大部分是 ESM loader 基础设施的固定开销（二次 import 仅 0.03 ms） |
| 清单 读 + 解析 | 0.27 ms |
| 9 条目 `existsSync` | 约 2.2 ms |
| 单轮巡检（报告 `durationMs`） | 19–29 ms |

启动路径不背 IO：首次巡检排在 `setTimeout(…, 0)`，`apply()` 立即返回；工具在首轮完成前
返回"尚未完成首次巡检"。巡检异常由 `safePatrol` 就地隔离，绝不逃逸到定时器掀翻进程。

## 装配与回滚

- 当前：**profile `deps` 的 `link:` + `bundles` 第 4 位（0-based #3）持久装配**（重启自动加载），
  包内 `cordis.patch.yml` 提供自包含 insert —— 2026-09-18 第六轮「去单点」后，不再依赖 injector registry 的运行时注入。
- 热重载（改代码后生效）：`dev_reload_package { packageName: 'dsh-local-supervisor' }`
- 回滚：`dev_uninject_plugin { match: 'dsh-local-supervisor' }` 会被执行器**拒绝**（监管层受保护，见上）。
  真回滚须从 profile 的 `deps` / `bundles` 移除，并删除 `E:\dsh-local\.state\`，重启后生效。

## 阶段路线

| 阶段 | 内容 | 状态 |
|---|---|---|
| 2 | 只读巡检 | ✅ 完成 |
| 3 | 准入门禁 + 熔断记账 + 工具面 | ✅ 完成 |
| 4 | 接入执行器：`local_apply`（inject 通道）+ `local_executor` 管辖 | ✅ 完成 |
| 5 | 清理（patch 残留 / 悬空引用 / 日志 / 退役重复包） | ✅ 完成 |
| 6 | 自动看守（只 disable 不卸载）· OS 级守护 · link 通道切清单驱动 | 🔄 进行中 |
