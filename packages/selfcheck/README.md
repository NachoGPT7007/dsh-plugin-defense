# dsh-selfcheck

DSH 自检（**只读**，**用完即走**）。与 `dsh-optimized-package` 平行：它专管功能优化，本包专管自检。

> **本目录就是正式装配位置**（profile 的 `link:` 依赖指向这里，改动即生效）。
> 另有一份逐文件同哈希的**开发副本**位于 `E:\DeepSeek Harness Workspace\dsh-selfcheck`
> （未装配；仅评审文档放在顶层而非 `docs\`）。**改动请改本目录**，改完可按需同步到那份。

## 它解决什么问题

2026-09-19 的实例：`@changfenhuang/dsh-genui` 连续三次安装失败，报
`atomic-write: timed out waiting for the writer lock`。根因不是网络、不是包本身，而是
`profiles/web/package.json.lock` 里躺着一个**孤儿写锁**——它记录的进程 17428 早已不存在，
但 dsh 的 `withFileLock` 设计上**不会**接管已存在的锁（源码注释：*orphan recovery is an
operator action*）。于是此后该 profile 上所有安装/更新/卸载都要先空等 120 秒再失败。

这类隐患的特点：**形成时完全静默**——持锁进程死掉的那一刻，锁文件本身没有任何变化，
不产生任何文件事件。所以本包不做常驻轮询，只在启动时醒来看一眼。

## 生命周期：用完即走

```
宿主启动 → 跑一轮自检
     ├─ 无 error/warn（info 不算异常）→ 立刻退场：
     │      不注册工具、不挂监听，本次生命周期结束，零资源占用
     └─ 有 error/warn  → 武装：注册查询工具 + 挂冲突监听，保持常驻等你修复；
                         修复后任一次自检转好 → 自动退场
```

实测（真实环境，非测试数据）：

| 场景 | 状态文件里的 lifecycle |
|---|---|
| 启动自检干净 | `stood-down` —— 启动自检：无异常，未注册任何资源 |
| 存在孤儿锁 | `armed` —— 发现待处理问题，保持常驻以便复查 |
| 修复后重载 | `stood-down` —— 启动自检：无异常，未注册任何资源 |

`~/.dsh/dsh-selfcheck.state.json` 里的 `lifecycle.phase` 就是这条生命周期的可观测量。

### 「退场」为什么不是「卸载自己」

字面意义的自杀式卸载**在这个环境里是有害的**。`dsh-super-injector` 的 SPEC 规范 1.3 记录：

> loader 对"非自己行为的 fiber dispose"标记 `entry.options.disabled = true`……
> **这是契约，不是技巧**（早期踩坑根因）

也就是说：插件自己 dispose 自己 → loader 认为"这不是我干的" → 把 `disabled: true`
**写回 profile 配置** → 下次启动它就不再加载，而且配置被污染。

所以本包改为**惰性退场**：释放全部资源（工具 / 监听 / watcher / effect），保留一个什么都不做的
fiber 外壳。效果等同"kill 掉自己"，但零契约风险、不写任何配置。下次宿主启动时，
它照常被 bundles 装配、照常自检。

## 告警出口：Toast + 报告文件 + 解决即回收

发现问题（error/warn）时，它有**三个出口**，都只在“问题未解决”期间存在：

| 出口 | 形态 | 寿命 |
|---|---|---|
| 前端 **Toast** | 页面顶部横幅：滑入 → 停留 12 秒 → 淡出；可「展开」看清单与处置建议、可「复制诊断」把开场白带走 | 宿主退场即注销路由，前端拿不到就静默 |
| **报告文件** `~/.dsh/selfcheck-ALERT.md` | 问题清单 + 证据 + 处置建议 + **可直接粘贴到新会话的开场白** | 武装时写入；**退场时送系统回收站**（可还原），不留历史文件 |
| **工具** `selfcheck` | 宿主内复查入口（仅武装期间注册） | 退场即注销 |

前端半边（`lib/client.js`）**零依赖手写 DOM**，无告警或路由不存在（已退场）时
**一个节点都不插、不留监听** —— 与宿主半边“无异常即零资源”是同一套哲学。
报告文件的清理是一个人工动作的反面：它是本包**自己写的文件**，所以由本包自己在其退场时回收。

## 触发时机

| 时机 | 说明 |
|---|---|
| **宿主启动** | 排到下一 tick 跑一次全量自检（不阻塞装配路径）；干净即退场 |
| **冲突信号**（仅武装期间） | ① 插件状态转入 `failed`（`internal/status` 事件）② 市场日志出现冲突特征（`fs.watch`） |
| **工具调用**（仅武装期间） | 调用 `selfcheck` 复查；转好即自动退场 |

全部事件驱动，**没有定时器**。孤儿锁能被发现的自然时机就是"下一次有人来看它"，
也就是启动时——轮询只是用更高的常态成本换同样一条信息。

## 只读边界（硬约束）

- ✅ 读 profile 目录、读市场日志、做一次 PID 存活探针（`process.kill(pid, 0)`）
- ✅ 唯一的写：自己的状态文件 `~/.dsh/dsh-selfcheck.state.json`
- ❌ 不删锁、不接管、不改 profile、不装插件、不碰 node_modules、不联网

自检发现孤儿锁**不会被本包清理**，只报告。孤儿锁的清理是人工动作。

## 用法

```sh
# 宿主内（仅当有问题、已武装时才有这个工具）
selfcheck

# 离线（不需要宿主、不受生命周期影响）：对当前 DSH_HOME 跑一遍并打印
node scripts/report.mjs
node scripts/report.mjs "C:\path\to\profiles"
```

离线报告的退出码：`0` 无错误，`2` 有错误（便于脚本化判定）。

> 无异常时宿主内没有 `selfcheck` 工具是**预期行为**（它已退场）。要主动查，用离线报告。

## 扩展方式（本体不动）

新增一类问题 = 新增一个文件 + 登记一行：

1. 写 `lib/checks/<类别>.mjs`，导出 `id` / `label` / `description` / `detect(context)`
2. 在 `lib/checks/index.js` 的 `CHECKS` 数组里加一行

`lib/index.js`（微内核：调度 + 汇总 + 报告 + 生命周期）**一行都不用改**。

检查项契约：

```js
export const id = 'xxx'
export const label = '某类'
export const description = '一句话说明检查什么'
export function detect(context) {
  // context: { name, home, pluginsRoot, statePath, pidAlive }
  // 返回 Finding[]：{ level: 'error'|'warn'|'info', check, code, target?, message, hint? }
  return []
}
```

硬要求：`detect` 必须**只读**、必须**防御性**（自己不抛异常）、**零第三方依赖**。

## 现有检查项

| id | 大类 | 检出什么 |
|---|---|---|
| `profile-lock` | 锁类 | 孤儿写锁（记录的 PID 已死）/ 锁内容损坏 / 正常持锁 |
| `pnpm-residue` | 残留类 | `.pnpm-lock.yaml.*.tmp`、`_tmp_<pid>_<hex>` 残留 |
| `vault-drift` | 记忆库类 | E 盘备份副本缺失 / 落后（≥20 张升 warn）/ 超前（活库疑似被误删）；win32 侧冻结库自动跳过（v4 阶段 1-3，2026-10-24） |

## 自测

```sh
node scripts/selftest.mjs
```

12 组 45 项断言：孤儿锁报出、正常持锁不误报、无锁静默、内容损坏降级、
pnpm 残留清点、**只读性**（跑完磁盘字节级无变化）、异常隔离（空 context / 不存在的路径都不抛）、
**生命周期**（干净即退场且不注册任何资源 / 有异常武装 / 修复后复查自动退场）、
**告警报告**（武装时落盘、含开场白与处置建议、退场时被回收）、
**渲染与分析**（Toast 载荷形状、摘要行、未知类型回退）、
**回收**（dryRun 不落地 / 走可还原通道 / 幂等）。

## 为什么不做成"自动挂靠子插件"

动态装配是 loader 契约级的高危动作——`_disposing` 豁免、patch 只能单顶层数组、
fiber 必须回挂 `entry.fiber`、失败必须回滚。`dsh-super-injector` 已用 382KB lib 把这些坑填平，
本包不重复付那笔代价。**目录内模块化**达成同样的"可扩展、不臃肿"，且零装载风险、
零 entry id 冲突、零自修改。详见 `docs/subplugin-architecture-review.md`。

## 工程约束

零依赖、零构建（直接跑 `lib/*.js`）、启动轻（首次自检排到下一 tick）、
不崩（单体检查项异常就地隔离）、工具面最小（只在**确实有问题**时才注册那 1 个工具——
无异常时连工具都不注册；工具目录体积 = 首轮 prefill 成本）。
