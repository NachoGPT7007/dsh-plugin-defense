# 安全模式验证清单（照做即可）

> **用途**：安全模式是 DSH 出问题时的**保命入口**，但它自 2026-09-18 建立以来**从未经历过真实重启验证**。
> 本文把这次验证拆成「照做即可」的步骤：精确命令 + 预期现象 + 不匹配时怎么办。
>
> **建立**：2026-09-20 · 批次 5（安全模式补强）
> **执行者**：需要人手动做第 2–6 步（Agent 无法从会话内重启 `dsh web`）
> **预计耗时**：5–10 分钟

---

## 0. 为什么必须由人来跑

`dsh web` 就跑在当前的 Agent 会话里，**Agent 不能自行重启它**（重启会杀掉自己）。
所以：Agent 负责把能自动化核验的部分做完（见第 1 节），人负责第 2–6 节的启动与观察。

---

## 1. 前置检查（Agent 已完成，可复核）

| 检查 | 结论 | 复核命令 |
|---|---|---|
| `safe-mode.yml` 的 entry id 是否能匹配到真实 loader entry | ✅ 30/30 全部匹配（第三方 Agent Teams 已于 2026-09-20 卸载并清理）（2026-09-20 核验：224 个 entry id 全集 + 42 个 `cordis.patch.yml` 的 93 条声明交叉印证） | 见第 5 节复查手段 |
| overlay 是否是纯静态、零求值 | ✅ 30 条 `disabled: true`，无 `!!js` | `Select-String -Path E:\dsh-local\safe-mode.yml -Pattern '!!js'`（应无输出） |
| 启动脚本是否设置安全模式判据 | ✅ `safe.cmd` 已含 `set DSH_LOCAL_SAFE_MODE=1` | `Select-String -Path E:\dsh-local\scripts\safe.cmd -Pattern 'DSH_LOCAL_SAFE_MODE'` |
| injector 是否有安全模式感知 | ✅ 批次 5 已加：命中判据即跳过 `autoRestore` 与 watch 自动重载 | `node --check E:\dsh-local\packages\dsh-super-injector\lib\index.js` |

**先跑一次 dry-run（不启动服务，最安全的第一步）**：

```cmd
dsh --profile web --patch "E:\dsh-local\safe-mode.yml" --dump-config
```

预期：命令**打印配置后退出**（不起服务），输出里 `dsh-pet` / `dsh-context` / `agent-team` 等应带
`disabled: true`（形如 `# == dsh-pet, patched by E:\dsh-local\safe-mode.yml → disabled: true`）。
若这一步就报错或看不到 overlay 生效，**停止后续步骤**，先修 overlay。

---

## 2. 取基线快照（重启前）

```cmd
cd /d "E:\DeepSeek Harness Workspace"
node .audit\baseline.mjs
```

预期：写出 `.audit\baseline.json`（14 个文件 SHA256 + 11 项结构事实）。
**这一步让你在事后能证明"安全模式没有修改任何配置文件"。**

---

## 3. 启动安全模式

1. 在当前 `dsh web` 窗口按 **Ctrl+C** 退出；
2. 运行：

```cmd
E:\dsh-local\scripts\safe.cmd
```

（等价于 `dsh --profile web --patch "E:\dsh-local\safe-mode.yml"`）

---

## 4. 逐项核对预期现象（7 项）

| # | 检查项 | 预期现象 | 不匹配时 |
|---|---|---|---|
| 1 | 启动成功 | 正常进入 UI，**无** `duplicate loader entry id`、无启动崩溃 | 见第 6 节处置 A |
| 2 | 核心 UI 可用 | 设置页能打开 · 会话列表正常 · 能发一条消息并收到回复 | 见处置 B |
| 3 | 修复入口可用 | 设置页的**插件市场**与**插件管理**面板能打开（这是安全模式存在的意义） | 见处置 B |
| 4 | 增强插件确实冻结 | 宠物不显示 · 鲸鱼挂件不在 · 任务板/图表 skill/多智能体等面板消失 | 见处置 C |
| 5 | **注入通道未被装回（批次 5 新增）** | 日志（`~/.dsh/super-injector/self-heal.log`）**没有** `自动恢复 <某个注入通道插件>`；`dev_plugin_status` 里该包不在 `[active]`，或 `local_list` 显示它未装配 | 见处置 D |
| 6 | **安全模式感知生效（批次 5 新增）** | `self-heal.log` 出现 `safe-mode-active: 安全模式生效（判据：env:DSH_LOCAL_SAFE_MODE=1 + argv:--patch safe-mode.yml）—— 已跳过 autoRestore 与 watch 自动重载` | 见处置 D |
| 7 | 工具面保留 | `local_doctor` 与 `dev_plugin_status` 仍可调用（能告诉你当前状态） | 见处置 B |

> 第 5/6 项是本次补强的重点：**改之前**，安全模式下 injector 会把 `registry.json` 里的注入插件
> 重新装回（`inject()` 内部会「清 disabled」），overlay 对注入通道完全无效。

---

## 5. 验证命令速查

```powershell
# 安全模式感知是否触发（判据 + 跳过动作）
Select-String -Path "$env:USERPROFILE\.dsh\super-injector\self-heal.log" -Pattern 'safe-mode-active' | Select-Object -Last 3

# 注入通道的插件有没有被装回（应无输出或只有跳过记录）
Select-String -Path "$env:USERPROFILE\.dsh\super-injector\self-heal.log" -Pattern '自动恢复' | Select-Object -Last 5

# 被冻结的 entry（官方 dump，最权威）
dsh --profile web --patch "E:\dsh-local\safe-mode.yml" --dump-config | Select-String -Pattern 'disabled: true' | Measure-Object

# overlay 的静态性（应无输出）
Select-String -Path E:\dsh-local\safe-mode.yml -Pattern '!!js'

# 安全模式有没有偷改配置文件（应显示 0 处差异）
cd "E:\DeepSeek Harness Workspace"; node .audit\baseline.mjs --compare
```

---

## 6. 失败处置

**A. 安全模式启动崩溃**
→ 直接 Ctrl+C，然后正常运行 `dsh web`（overlay 只在 `--patch` 时参与，**无需回滚任何文件**）。
→ 若崩溃信息指向某个 `- id:`，说明该 entry 与 overlay 的禁用方式不兼容；把该行临时注释掉再试，并记录到第 7 节。

**B. 核心 UI 或修复入口打不开**
→ 这说明安全模式的"保留集"判断有偏差（保留太少 / 依赖被误伤）。
→ 先 Ctrl+C 回正常模式；再把对应的第三方 `- id:` 注释掉（放开一个）重试，二分定位。
→ 结论记入第 7 节，并同步修正 `safe-mode.yml` 与 README 的"保留"行。

**C. 增强插件照常加载（冻结没生效）**
→ 用 `--dump-config` 复查 overlay 是否被解析（第 1 节）；若 overlay 生效但插件仍在，
  说明该 entry 的 id 与 `- id:` 不符 —— 用 `dev_plugin_status` 找到真实 id 后修正 `safe-mode.yml`。

**D. 注入插件被装回了 / 没有 `safe-mode-active` 日志**
→ 说明 injector **没有拿到判据**。依次检查：
   1. `safe.cmd` 里 `set DSH_LOCAL_SAFE_MODE=1` 是否在 `dsh` 调用**之前**（同一条命令块内）；
   2. 是否绕过了 `safe.cmd` 直接启动（那就靠 argv 判据：命令行必须出现 `safe-mode.yml` 字样）；
   3. injector 是否加载的是新版 `lib/index.js`（`Select-String -Path ...lib\index.js -Pattern 'safeModeReasons'` 应有命中）。
→ 这是**唯一会造成"以为进了安全模式其实没有"的路径**，务必查清再记录结论。

**通用回滚**：本批次 6 个文件均有 `*.bak-20260920-batch5` 备份，原地复制回去即回滚。

---

## 7. 结果记录表（验证后填这里，并同步到 CHANGELOG）

| # | 检查项 | 结果 | 现象/证据 | 时间 |
|---|---|---|---|---|
| 1 | 启动成功 | ☐ 通过 ☐ 失败 | | |
| 2 | 核心 UI 可用 | ☐ 通过 ☐ 失败 | | |
| 3 | 修复入口可用 | ☐ 通过 ☐ 失败 | | |
| 4 | 增强插件冻结 | ☐ 通过 ☐ 失败 | | |
| 5 | 注入通道未装回（新） | ☐ 通过 ☐ 失败 | | |
| 6 | 安全模式感知（新） | ☐ 通过 ☐ 失败 | | |
| 7 | 工具面保留 | ☐ 通过 ☐ 失败 | | |

**总体结论**：☐ 安全模式可用（保命入口成立） ☐ 有问题（已记录处置过程）

**退出安全模式**：Ctrl+C，然后正常运行 `dsh web` 即回到完整模式 —— overlay 不参与装配，无需回滚。
