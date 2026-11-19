# dsh-protocol-layer · DSH 统一协议层（宿主侧）

> 覆盖在**插件层之上**、**监督层之下**。
> 只做协议转换 —— 不修改任何文件、不做功能性补丁。

## 它解决什么问题

DSH 本体升级时，会改签或移除对外的服务协议。第三方插件是按旧协议写的，
于是出现两类**看起来毫不相干**的故障：

| 形态 | 触发条件 | 现象 |
| --- | --- | --- |
| **硬失败** | `ctx.inject(["settings"], cb)` 回调内调用已移除的方法 | 回调抛 `TypeError`，fiber 失败，但 loader entry 仍显示 active —— GUI 里看不出异常 |
| **静默跳过** | `ctx.inject(["settingsScope"], cb)`，而该服务已不存在 | **回调永不执行**：不抛错、不打日志，插件的设置卡片凭空消失 |

第二种最要命：cordis 的注入语义决定了服务不存在时回调直接不跑，没有任何信号。

## 协议层怎么做

在运行时把被改签/移除的协议**重建为兼容面**，插件一个字节都不用改：

- **P1** `settingsScope` 服务重建 —— `bind({ namespace })` → `scope{ getSnapshot(), subscribe() }`
- **P2** `settings.register(ns, schema, options)` → `scope{ get(), watch() }`
- **P3** `settings.installSection(ctx, ns, schema, value, options)`
- **P4** `settings.get(ns)`
- **P5** `settings.set(ns, value)`
- **P7** `webUiSettings` —— 不主动提供；消费方 `(ctx.get("webUiSettings") ?? ctx.settingsScope)` 在 P1 就位后自行回退成功

### 兼容存储

新版 settings 服务只对声明了 `.volatile()` 的字段开放读写，而第三方插件的 Config
没有 volatile 字段 —— 官方 `describe()` 会跳过它们，`write()` 会抛
`Plugin entry "X" has no volatile fields`。

因此协议层自带一份 `namespace → { value, revision }` 的落地存储
（`<DSH_HOME>/protocol-layer/profiles/<profile>/store.json`），作为官方路径不可用时的读写后端：

```
snapshot(ns)  →  官方 settings.describe()  →  协议层存储  →  插件声明的默认值
write(ns, v)  →  官方 settings.update()    →  失败则落协议层存储
```

### 数据目录：按 profile 隔离（批次 4 · 2026-09-29）

本插件在 `web` 与 `desktop` 两个 profile 都已装配，而数据根曾经写死
`<DSH_HOME>/protocol-layer` —— 两个实例轮流覆盖对方的 `store.json` / `status.json` /
`registry.json` / `capabilities.json` / `unknowns.json` 与 `snapshots/`（已实测确认）。
现在数据根**按 profile 分子目录**：

```
<DSH_HOME>/protocol-layer/profiles/<profile>/store.json
<DSH_HOME>/protocol-layer/profiles/<profile>/status.json
<DSH_HOME>/protocol-layer/profiles/<profile>/registry.json
<DSH_HOME>/protocol-layer/profiles/<profile>/capabilities.json
<DSH_HOME>/protocol-layer/profiles/<profile>/unknowns.json
<DSH_HOME>/protocol-layer/profiles/<profile>/snapshots/     ← 新还原点仓库
<DSH_HOME>/protocol-layer/profiles/<profile>/.backups/
```

- **profile 解析链**（宿主、带外 CLI、监督层共用 `lib/rollback.js#resolveProfileName`，单真源）：
  `options.profile` → `basename(options.profileDir)` → `$DSH_PROFILE` → `'web'` 兜底。
- **兜底规则**：解析不到任何 profile（离线 CLI / 无 profileContext）即落 `profiles/web`
  （web 单实例兼容模式）；profile 名里的路径分隔符与 `..` 在拼路径前被剥掉。
- **显式覆盖入口**：宿主配置项 `config.dataDir` / 带外 CLI `--data-dir`，
  置为绝对路径即整体接管数据根（此时 `storeFile` / `statusFile` / … 缺省值都跟着走）。

**迁移兼容（旧数据不成孤儿）**：新路径优先读；新路径不存在而旧根
`<DSH_HOME>/protocol-layer/` 存在时**回落读**旧根（只读）；写入一律只落新路径；
旧文件不删、不自动搬迁（避免两个实例同时首启抢迁移）。旧根逐文件处置：

| 旧根内容 | 处置 |
| --- | --- |
| `store.json` | 回落读（新路径一出现即自动改读新路径） |
| `registry.json` | 回落读 |
| `capabilities.json` | 回落读（unknowns 差异的基线） |
| `status.json` | 回落读（快照第 4 项 fiber 健康的兜底来源） |
| `unknowns.json` | 视为废弃（只写不读，包内无读取路径） |
| `snapshots/`（迁移前的还原点） | 回落读：`list` / `plan` / `verify` / `doctor` 照样能用；但它**永不被滚动淘汰、永不被写**（对新仓库的淘汰逻辑只作用于新仓库；对旧还原点执行 `apply` 时审计日志改落新根的 `.backups/`） |

## P8：客户端 slot `chain → list` 适配（批次 2 起已实现）

0.1.7 把 `conversation.chat.turnTail` 等槽由 `chain` 改为 `list`，而
`@deepseek-ai/dsh-client-ui-slots/lib/index.js:182` 对 list 槽硬校验 `options.id`；
按 0.1.6 chain 语义写的第三方注册（只有 `select`、没有 `id`）会抛
`list slot "X" requires options.id`，其**客户端半面整体 apply 失败**。

适配发生在**客户端半边** `lib/client.js`（宿主侧确实够不到浏览器 ctx）：
在浏览器 ctx 的 `slots` 服务实例上包装 `register` ——

```
旧式注册（有 select、无 id/key）──► 原实现 ──► 被 list 校验拒绝
                                        └──► 补一个稳定 id 重试一次
新式注册（已带 id / key）        ──► 原实现（完全不受影响）
其它错误                        ──► 原样抛出（不吞错）
```

- 合成 id 形态：`protocol-layer:legacy:<slot>:<owner>:<priority>`（幂等、不冲突）
- 诊断面（浏览器控制台）：`__dshProtocolLayer__.slotsCompat`
  → `{ installed, patched, reason, kinds }`；`installSlotsCompat()` 可手动重试安装
- ⚠ **时机约束**：本层若晚于目标第三方客户端插件装配，包装来不及生效。
  该顺序需在隔离副本中核实（批次 4 验收项）

## 明确不做（超出「协议转换」边界）

- **P9** 已从本体移除的包引用（如 `@deepseek-ai/dsh-workflow-worker-thread`）——
  属构建期依赖修复，归 `dsh-optimized-package`
- **P6 属性面**（`settings.revision` / `settings.namespaces`）—— 分批 2 复核确认
  **无真实消费者**（批次 0 的 9 处命中实为 `dsh-llm-verifier` 自身 state 字段
  `at.settings.revision` 与 describe 结果里的 namespaces 数组），暂不实现

## 装配路径（批次 1）

`config.engine = 'rules' | 'legacy'`（缺省 `rules`）：

- `rules`：`能力探测 → lib/rules.js 规则表逐条 bridge/yield → 自检 → 落盘证据`；
  单条规则异常只记账，整体装配异常**自动退回 legacy** 并写告警
- `legacy`：迁移前的硬编码顺序（bridge → provide → refresh）
- 两条路径跑的是**同一份实现**（`bridgeImpls()` 单点定义），行为等价
- 运行期可切换：`instance().setEngineMode('legacy' | 'rules')`

配套数据（`<DSH_HOME>/protocol-layer/`）：

| 文件 | 作用 |
|---|---|
| `registry.json` | 注册关系持久化；启动时**回放**，补上「热重载后 `ownedNamespaces` 丢失」（D4）|
| `capabilities.json` | 能力探测结果（服务 / settings 方法面 / slots 形态）|
| `unknowns.json` | 相对上一份能力快照的**未覆盖断裂面** —— 补规则的作业入口 |

## 幂等与让位

协议层**只在方法确实缺失时**才补。本体一旦自行把某个协议加回来：

- 方法面：`if (isFn(settings[method]))` 命中 → 记入 `alreadyPresentMethods`，不覆盖
- 服务面：`ctx.provide` 因重名抛错 → 捕获后让位

所以协议层永远只是「垫片」，不会变成「替代实现」；上游修好后随版本退役即可。

## 失败隔离

协议层的存在意义就是「让 DSH 照常启动」，因此：

- 只 import `node:` 内置模块，**零运行时依赖、无构建步骤**
- 任何一步出错都只写日志 —— 桥接、快照、通知、落盘全程 `try/catch`
- `apply()` 整体包在 `try/catch` 里，启动期异常不会冒泡到 loader

## 装配

`cordis.patch.yml` 让它成为自包含 bundle 插件：profile 把包名加进
`dsh.profile.bundles`（或作为 `link:` 依赖被装配）即可，无需再手写 profile 的 patch。

```bash
# 开发期热装配（免重启）
dev_install_package  E:\dsh-local\packages\dsh-protocol-layer

# 改完代码热重载
dev_reload_package   { packageName: "dsh-protocol-layer" }
```

## 运行状态

每次启动、写入、以及状态查询都会落盘一份报告，供监督层与诊断读取：

```
<DSH_HOME>/protocol-layer/profiles/<profile>/status.json
```

（无 profile 上下文时兜底落到 `profiles/web/`；旧根同名文件仅作回落读，见上文「数据目录按 profile 隔离」。）
字段包含：已桥接方法 / 本体已自带的方法 / 官方命名空间 / 协议层存储命名空间 /
各计数（scopesCreated、reads、writes、officialWrites、storeWrites、changeEvents）。

## 目录

```
dsh-protocol-layer/
├── package.json          零依赖声明 + dsh.bundle.patch
├── cordis.patch.yml      自包含 bundle 装配声明
├── README.md
├── bin/
│   ├── dsh-protocol-rollback.mjs          带外回退 CLI（DSH 起不来时的救火入口）
│   └── dsh-protocol-mirror-settings.mjs  设置镜像的一次性/带外入口
└── lib/
    ├── index.js          协议层实现（CompatStore + ProtocolLayer + apply）
    ├── rollback.js       还原点内核（宿主 / CLI / 监督层共用；数据根 profile 解析真源）
    ├── engine.js         规则引擎
    ├── rules.js          规则表
    └── client.js         客户端半面
```

## 设置镜像（settings mirror）：让设置真正到达插件宿主半边

**问题**：新版 settings 服务只对声明了 `.volatile()` 的字段开放表单读写，第三方插件的
Config 没有 volatile 字段 —— 官方 `write()` 会抛 `has no volatile fields`。因此卡片的写入
只能落进协议层的兼容存储（`store.json`）。但插件的**宿主半边**在自己的 `apply()` 里只读一次
loader entry 的 `config`，既不读兼容存储、也没有任何订阅 —— 两边彻底脱节：**设置页显示得对，
插件行为却永远停在 Config 默认值**。

实测（`@linxin666/dsh-remote-web-ui`）：把设置层 `requirePairingForLan` 改成 `false`
（revision 4 落库成功），宿主 `/api/pair/status` **仍报 `true`**。宿主由此只拿到默认
`autoTunnel: false` / `lanBind: undefined` → `lanBases` 为空、`publicBase` 未设 →
配对相位恒为 `lan-required` → `/api/pair/issue` 返回 409 → **二维码根本签不出来**（手机连不上）。

**做法**：把代管命名空间的有效值写成 profile patch 末尾的**同 id 部分重声明**：

```yaml
- id: <ns>
  config:
    <有效值>
```

之所以可行：①「Under the 0.1.7 settings model the namespace IS the Host profile entry id」
（remote-web-ui 宿主源码原话），故 `ns` 直接就是条目 id；② patch 支持同 id 后者生效的部分
重声明（本 profile 的 heal 段就是 `- id: pet` + 单字段的写法）。

**同时覆盖两种装配形态**：家族的 `web-ui-<x>` 行是 shell，其契约是
`ctx.plugin(pkg, config?.config)` —— 值必须挂在它的 `config.config` 下；而独立包条目
（`id === ns`）直接吃顶层 `config`。两者谁先 apply 取决于装配顺序，只写一处就可能落空，
所以镜像对两者都写（shell 的 `plugin` 键从各级 bundle patch 的 `config.plugin` 取回并保留）。

**安全边界**：只镜像**已在 patch 里声明过同名 id** 的命名空间，绝不为未知 ns 凭空造条目
（`skin-background` / `skin-custom-theme` 等「命名空间 != 条目 id」的项会被跳过并记进
`status.json` 的 `settingsMirror.skipped`）。写盘用「临时文件 + rename」原子替换，块可整体重写、幂等。

**生效时机**：patch 在装配时读取，因此镜像对**下一次装配**生效（本进程内已有 fiber 不变）。
宿主内的协议层在「每次设置写入后」与「启动时」各镜像一次；带外可用
`node bin/dsh-protocol-mirror-settings.mjs [--dry-run] [--ns <ns>] [--profile web]` 立刻物化既有值。
