/**
 * dsh-protocol-layer · 客户端半面（浏览器侧协议层）
 *
 * 职责
 * ────
 * 在浏览器 ctx 上重建本体内已被移除的 `settingsScope` 服务「面」。
 *
 * 为什么需要它
 * ────────────
 * DSH 0.1.7-alpha.1 的 web 前端 bundle（dsh-web-frontend/dist/assets/*.js，仅
 * vendor-CCJJTK99.js 与 index-DU8FBaxM.js 两个文件）对 `settingsScope` 与
 * `webUiSettings` 零命中，而 profile 内 21 个客户端文件按
 *     (ctx.get("webUiSettings") ?? ctx.settingsScope).bind({ namespace })
 * 取用设置面。`@linxin666/dsh-client-ui-web-ui-settings` 的客户端更把
 * `settingsScope` 写进必需服务 inject（连同 slots/locale/connection/remote），
 * 该服务缺失即整个客户端半面不 apply —— 于是它自己那个
 * `super(ctx, "webUiSettings")` 从未被构造，全部第三方插件设置卡片从设置页消失。
 *
 * 本层做什么 / 不做什么
 * ────────────────────
 * 做：让 `settingsScope.bind(spec)` 这个 API 重新存在且可调用，解开依赖链；
 *     并在本体与上层兼容面都缺席时，用同源 HTTP bridge
 *     （/api/dsh-web-ui-settings/{describe,mutate}，由
 *     `@linxin666/dsh-client-ui-web-ui-settings` 的宿主半面提供）自行读取与写回
 *     设置，使 bind() 得到的 scope 能真正走到 status:"ready"。
 * 不做：不新增设置存储、不改写宿主 YAML 的读写语义。写回请求由宿主侧
 *       makeBridgeHandlers 按既有 allowlist（settings.yaml 的
 *       web_settings_namespaces ∩ 已注册命名空间）裁决，越权即被拒绝。
 *
 * 与 web-all 兼容面的关系（重要）
 * ──────────────────────────────
 * web-all 的 createCompatScope 为每个消费点建双通道：primary（官方
 * settingsScope，即本层）非 ready 时，回退到它自己用 fetch 搭的 bridge 通道。
 * 因此本层 scope 的**初值必须是 status:"unavailable"**（这是触发该回退的信号，
 * 不可改成 loading/ready）；随后本层自行拉一次 describe 并升级为 ready。
 * 于是：
 *   · 走 web-all 兼容面的调用点：primary 直接可用，行为从「绕道回退」变为直连；
 *   · 只拿到裸 ctx.settingsScope 的调用点（web-all 内嵌子插件等）：
 *     从「恒 unavailable ⇒ 卡片显示『该设置段未暴露』」变为真实可用。
 * 两层读的是同一个宿主 bridge、同一份数据，不会产生分歧。
 *
 * 与宿主侧对称
 * ────────────
 * lib/index.js 的 provideSettingsScope() 在 Node 侧做同一件事；两半共用
 * 「__protocolLayer 版本标记 + bind/namespaces/scope 三方法 + 让位语义」的形态。
 *
 * P8（批次 2 新增）：客户端 slot 的 chain → list 适配
 * ─────────────────────────────────────────────────
 * 0.1.7 把 `conversation.chat.turnTail` 等槽由 `chain` 改成 `list`，而
 * `@deepseek-ai/dsh-client-ui-slots/lib/index.js:182` 对 list 槽硬校验
 * `options.id`；按 0.1.6 的 chain 语义写的第三方注册（只有 `select`、没有 `id`）
 * 于是抛 `list slot "X" requires options.id`，其客户端半面整体 apply 失败。
 * 本层在浏览器 ctx 上包装 `slots.register`：**仅当**「有 select、无 id/key」的
 * 旧式注册真的被 list 校验拒绝时，补一个稳定 id 重试一次；正常路径（已带
 * id/key 的新式注册）走原实现，完全不受影响。不改任何第三方文件。
 *
 * ⚠ 时机约束：本层若在目标第三方客户端插件**之后**装配，包装就来不及救它。
 * 批次 4 需在隔离副本中核实装配顺序（见诊断面 __dshProtocolLayer__.slotsCompat）。
 */

window.__ModuleLoader__.load({
	id: "dsh-protocol-layer",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const PROTOCOL_LAYER_VERSION = "0.1.0";
		const LOG_PREFIX = "[dsh-protocol-layer]";

		/** 宿主 bridge 前缀与 describe 结果的合并缓存窗口。 */
		const BRIDGE_PREFIX = "/api/dsh-web-ui-settings";
		const DESCRIBE_CACHE_MS = 1000;

		/**
		 * 「未托管」快照 —— 初值与失败态。
		 *
		 * 初值必须是 unavailable 而非 loading：web-all 的 createCompatScope 只在
		 * primary 非 ready（且为 unavailable）时才启动它自己的 bridge 回退。
		 * 本层随后自行 load() 升级为 ready；请求失败或命名空间未在宿主注册时
		 * 退回此形态。绝不能返回 status:"ready" 配 undefined 值，那会让下游把
		 * 空数据当作真实设置（web-all 的 project() 只在 primary ready 时才采信）。
		 */
		const UNAVAILABLE_SNAPSHOT = Object.freeze({
			status: "unavailable",
			value: undefined,
			revision: undefined,
		});

		function isObject(value) {
			return typeof value === "object" && value !== null && !Array.isArray(value);
		}

		function describeError(err) {
			if (err instanceof Error) return `${err.name}: ${err.message}`;
			return String(err);
		}

		function log(message, level = "info") {
			const sink = level === "warn" ? console.warn : console.info;
			sink.call(console, `${LOG_PREFIX} ${message}`);
		}

		/** settingsScope.bind(spec) —— 容错解析命名空间（对称宿主侧 namespaceOf）。 */
		function namespaceOf(spec) {
			if (typeof spec === "string" && spec !== "") return spec;
			if (isObject(spec)) {
				for (const key of ["namespace", "ns", "id", "name"]) {
					const value = spec[key];
					if (typeof value === "string" && value !== "") return value;
				}
			}
			return undefined;
		}

		/* ────────────────────────── 宿主 bridge 数据面 ────────────────────────── */

		/** 与 web-all createBridgeApi 等价的响应形状校验。 */
		function isBridgeResult(value) {
			if (!isObject(value)) return false;
			if (typeof value.ok !== "boolean") return false;
			if (value.ok) return isObject(value.value);
			return typeof value.code === "string" && typeof value.message === "string";
		}

		const MALFORMED = Object.freeze({
			ok: false,
			code: "internal",
			message: "bridge malformed response",
		});
		const UNREACHABLE = Object.freeze({
			ok: false,
			code: "internal",
			message: "settings bridge unreachable",
		});

		/** POST 到宿主 bridge；网络异常向上抛出，HTTP/形状异常归一化为失败结果。 */
		async function postBridge(path, body) {
			const impl = globalThis.fetch;
			if (typeof impl !== "function") {
				throw new Error("settings bridge unreachable: fetch is unavailable");
			}
			const response = await impl(`${BRIDGE_PREFIX}${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
				credentials: "same-origin",
			});
			if (!response.ok) {
				return {
					result: { ok: false, code: "internal", message: `bridge HTTP ${response.status}` },
				};
			}
			let payload;
			try {
				payload = await response.json();
			} catch {
				return { result: MALFORMED };
			}
			// 宿主 bridge 的实测外壳是 { ok, value }（见宿主 lib/index.js 的
			// makeBridgeHandlers.describe —— 它直接 return { ok: true, value: {...} }，
			// 没有 result 包装）；这里两种形态都认，以免上游加回包装层时再次失效。
			const direct = isObject(payload) ? payload : undefined;
			const nested = isObject(payload) ? payload.result : undefined;
			const result = isBridgeResult(direct)
				? direct
				: isBridgeResult(nested)
					? nested
					: MALFORMED;
			return { result };
		}

		/**
		 * describe 结果共享缓存：同一 tick 内 20+ 个 scope 同时 bind，只发一次请求；
		 * 短 TTL 保证设置面板重新打开时能拿到新数据，写回成功后立即失效。
		 */
		let describeCache = null;
		let describeInflight = null;

		function invalidateBridge() {
			describeCache = null;
		}

		function readDescribe() {
			if (describeCache !== null && Date.now() - describeCache.at < DESCRIBE_CACHE_MS) {
				return Promise.resolve(describeCache.payload);
			}
			if (describeInflight === null) {
				describeInflight = (async () => {
					try {
						const payload = await postBridge("/describe", {});
						if (payload.result.ok) describeCache = { at: Date.now(), payload };
						return payload;
					} finally {
						describeInflight = null;
					}
				})();
			}
			return describeInflight;
		}

		/** 逐字段落盘判定（照抄 web-all :148-167，secrets 字段以宿主标记为准）。 */
		function judgeLandedFields(fields, view) {
			const secretSet = new Map();
			for (const secret of view.secrets ?? []) {
				if (isObject(secret) && Array.isArray(secret.path)) {
					secretSet.set(secret.path.join("."), secret.set);
				}
			}
			const user = view.user;
			return fields.map(({ field, op, value }) => {
				const secretFlag = secretSet.get(field);
				if (secretFlag !== void 0) return { field, landed: secretFlag };
				if (op === "set") {
					return {
						field,
						landed: user !== void 0 && Object.hasOwn(user, field) && user[field] === value,
					};
				}
				return { field, landed: user === void 0 || !Object.hasOwn(user, field) };
			});
		}

		/* ─────────────────────────── scope 实例 ─────────────────────────── */

		const readyNamespaces = new Set();
		/** bind() 过的命名空间台账（诊断面用）。 */
		const boundNamespaces = new Set();

		/**
		 * 活着的 scope 的重读入口（namespace → 强制重跑 describe 的函数）。
		 *
		 * 用途：消费方（web-all 的卡片控制器）只在挂载时 bind 一次，之后不会再来问；
		 * 若那一刻宿主恰好缺段（插件宿主半面尚未 apply，或协议层实例刚被热重载重建），
		 * scope 就会永久停在 unavailable。退避重试覆盖头十几秒，更晚的恢复靠这个入口补：
		 * 控制台执行 __dshProtocolLayer__.reload() 即可让所有 scope 重读一次宿主 bridge。
		 */
		const liveScopes = new Map();

		function syncDiagnostics() {
			const face = globalThis.__dshProtocolLayer__;
			if (!isObject(face)) return;
			face.readyNamespaces = Array.from(readyNamespaces);
			// 一并刷新，否则诊断面里的绑定清单会停在创建诊断面那一刻
			face.boundNamespaces = Array.from(boundNamespaces);
		}

		/**
		 * 构造兼容 scope。
		 *
		 * 消费方契约（普查自 profile 内 21 个客户端文件 / 100+ 调用点）：
		 *   · scope.getSnapshot() → { status, value, revision, writable }
		 *   · scope.subscribe(cb) → unsubscribe
		 *   · scope.load?.()      → Promise   （web-all 的 reloadPrimary 会 await 它）
		 *   · scope.set / unset / mutate / mutateBatch → Promise
		 *     （CardForm 系消费方保存时走 mutateBatch({field, op, value})）
		 */
		function createScope(namespace) {
			boundNamespaces.add(namespace);
			// 闭包延迟求值：这里只登记入口，enqueue/read 到真正调用时才需已初始化
			liveScopes.set(namespace, () => enqueue(() => read()));
			const listeners = new Set();
			let snapshot = UNAVAILABLE_SNAPSHOT;
			let disposed = false;
			let tail = Promise.resolve();

			const publish = (next) => {
				snapshot = next;
				for (const listener of Array.from(listeners)) {
					try {
						listener(next);
					} catch {
						// 消费方回调异常不得中断协议层
					}
				}
			};

			/** 串行队列：读与写按调用次序执行，避免 revision 竞争。 */
			const enqueue = (operation) => {
				const task = tail.then(async () => {
					if (disposed) return void 0;
					return operation();
				});
				tail = task.catch(() => {});
				return task;
			};

			const writableOf = (writable) =>
				writable === undefined ? snapshot.writable === true : writable === true;

			/**
			 * 宿主暂时缺段时的退避重试。
			 *
			 * 触发场景：插件宿主半面尚未 apply（settings.register / installSection 还没跑），
			 * 或协议层实例刚被热重载重建（ownedNamespaces 清空，见宿主侧 index.js 的说明）。
			 * 这两种情况都是暂态的，但消费方创建 scope 后不会再来问，只预热一次就会永久
			 * 停在 unavailable —— 所以这里自己按退避补几次。
			 */
			const RETRY_DELAYS = [800, 2000, 5000, 10000];
			let retryIndex = 0;
			let retryTimer = null;

			const scheduleRetry = () => {
				if (disposed || retryTimer !== null || retryIndex >= RETRY_DELAYS.length) return;
				const delay = RETRY_DELAYS[retryIndex];
				retryIndex += 1;
				retryTimer = setTimeout(() => {
					retryTimer = null;
					if (disposed) return;
					enqueue(() => read()).catch(() => {});
				}, delay);
			};

			/** 读成功即复位退避，下一次缺段重新从最短间隔开始。 */
			const cancelRetry = () => {
				if (retryTimer !== null) clearTimeout(retryTimer);
				retryTimer = null;
				retryIndex = 0;
			};

			const accept = (view, writable) => {
				const section = isObject(view) ? view.value : undefined;
				// 与 web-all accept 对齐：值为 undefined 时不升级为 ready
				if (section === undefined) return;
				const next = {
					status: "ready",
					value: section,
					revision: view.revision,
					writable: writableOf(writable),
					mode: "host",
				};
				if (view.base !== undefined) next.base = view.base;
				if (view.user !== undefined) next.user = view.user;
				readyNamespaces.add(namespace);
				cancelRetry();
				publish(next);
				syncDiagnostics();
			};

			const markUnavailable = (writable) => {
				readyNamespaces.delete(namespace);
				publish({
					status: "unavailable",
					value: undefined,
					revision: undefined,
					writable: writableOf(writable),
				});
				syncDiagnostics();
				scheduleRetry();
			};

			async function read() {
				let payload;
				try {
					payload = await readDescribe();
				} catch {
					markUnavailable(undefined);
					return;
				}
				const result = payload.result;
				if (result.ok !== true) {
					markUnavailable(undefined);
					return;
				}
				const value = result.value;
				const list = Array.isArray(value.namespaces) ? value.namespaces : [];
				const view = list.find((candidate) => isObject(candidate) && candidate.ns === namespace);
				if (view === undefined) {
					markUnavailable(value.writable);
					return;
				}
				accept(view, value.writable);
			}

			async function writeBatch(fields, expectedRevision) {
				const revision = expectedRevision ?? snapshot.revision;
				const ops = fields.map(({ field, op, value }) =>
					op === "set" ? { op, path: [field], value } : { op, path: [field] },
				);
				const body = { ns: namespace, ops };
				if (revision !== undefined) body.expectedRevision = revision;
				let payload;
				try {
					payload = await postBridge("/mutate", body);
				} catch {
					await read();
					return { ok: false, fields: [], code: "internal", message: UNREACHABLE.message };
				}
				const result = payload.result;
				if (result.ok !== true) {
					const refusal = result.ok === false ? result : UNREACHABLE;
					await read();
					return { ok: false, fields: [], code: refusal.code, message: refusal.message };
				}
				const view = result.value;
				invalidateBridge();
				accept(view, undefined);
				return { ok: true, fields: judgeLandedFields(fields, view) };
			}

			async function write(op) {
				const revision = snapshot.revision;
				const body = { ns: namespace, ops: [op] };
				if (revision !== undefined) body.expectedRevision = revision;
				let payload;
				try {
					payload = await postBridge("/mutate", body);
				} catch {
					await read();
					return;
				}
				if (payload.result.ok !== true) {
					await read();
					return;
				}
				invalidateBridge();
				accept(payload.result.value, undefined);
			}

			const scope = {
				namespace,
				getSnapshot() {
					return snapshot;
				},
				subscribe(listener) {
					if (typeof listener !== "function") return () => {};
					listeners.add(listener);
					return () => {
						listeners.delete(listener);
					};
				},
				load() {
					return enqueue(() => read());
				},
				set(field, value) {
					return enqueue(() => write({ op: "set", path: [field], value }));
				},
				unset(field) {
					return enqueue(() => write({ op: "unset", path: [field] }));
				},
				/** 形态： { path: [...], op, value? } —— 对称 web-all BridgeScopeController.mutate */
				mutate(fields, expectedRevision) {
					return enqueue(async () => {
						const bridgeFields = fields.map(({ path, op, value }) =>
							value === undefined
								? { field: path.join("."), op }
								: { field: path.join("."), op, value },
						);
						const result = await writeBatch(bridgeFields, expectedRevision);
						if (!result.ok) {
							throw new Error(result.message ?? result.code ?? "settings mutation rejected");
						}
					});
				},
				/** 形态： { field, op, value? } —— 直接吃 CardForm 的待落盘字段 */
				mutateBatch(fields, expectedRevision) {
					return enqueue(() => writeBatch(fields, expectedRevision));
				},
				dispose() {
					disposed = true;
					cancelRetry();
					listeners.clear();
					liveScopes.delete(namespace);
					readyNamespaces.delete(namespace);
					syncDiagnostics();
				},
			};

			/**
			 * 预热：多数消费方创建后只 getSnapshot()，从不主动 load()，若不自拉一次
			 * 就永远停在 unavailable。这里 fire-and-forget，且失败不影响创建方。
			 */
			scope.load().catch(() => {});

			return scope;
		}

		/** 服务面本体（形态对称宿主侧 provideSettingsScope 里的 service 对象）。 */
		const service = {
			/** 标记：便于运行期识别这是协议层重建的兼容面（版本字符串，非实例） */
			__protocolLayer: PROTOCOL_LAYER_VERSION,
			bind(spec) {
				const namespace = namespaceOf(spec);
				if (namespace === undefined) {
					throw new Error("settingsScope.bind: 缺少 spec.namespace");
				}
				return createScope(namespace);
			},
			/** 列出当前已产生过的 scope 命名空间（诊断用；同时含未 ready 的） */
			namespaces() {
				return Array.from(boundNamespaces);
			},
			/** 兼容个别插件对 scope 工厂的直接调用 */
			scope(namespace) {
				return createScope(namespace);
			},
		};

		/* ────────────────────────── P8：slots chain → list 适配 ────────────────────────── */

		/** 包装标记（幂等：重复安装时直接让位给已有包装）。 */
		const SLOTS_MARK = Symbol.for("dsh-protocol-layer.slots-bridge");

		/** list 槽拒绝「无 id 注册」的报错形态（取自 slots/index.js:182 实测文本）。 */
		function isMissingListIdError(err) {
			return err instanceof Error && /list slot ".+" requires options\.id/.test(err.message);
		}

		/**
		 * 为旧式（chain 语义）注册合成稳定 id。
		 * 目标：同一插件在同一槽、同一优先级上重复注册拿到同一个 id（幂等），
		 * 不同插件/不同优先级互不冲突。
		 */
		function legacyEntryId(options, component) {
			const owner =
				(typeof options.registrant === "string" && options.registrant !== "" ? options.registrant : undefined) ??
				(typeof component === "function" && component.name ? component.name : undefined) ??
				"anonymous";
			return `protocol-layer:legacy:${options.name}:${owner}:${options.priority ?? 0}`;
		}

		/**
		 * 包装 slots.register。
		 * 判定条件刻意收窄：**有 select、且既无 id 也无 key** 才走兼容分支 ——
		 * 这正是「0.1.6 chain 写法」的特征；新式注册一个字节都不会被改。
		 */
		function wrapSlotsRegister(original) {
			const wrapped = function register(options, component) {
				if (!isObject(options)) return original.call(this, options, component);
				const legacyChainStyle =
					options.select !== undefined && options.id === undefined && options.key === undefined;
				if (!legacyChainStyle) return original.call(this, options, component);
				try {
					return original.call(this, options, component);
				} catch (err) {
					if (!isMissingListIdError(err)) throw err;
					const patched = { ...options, id: legacyEntryId(options, component) };
					log(
						`slots.register 兼容（P8）："${options.name}" 缺 options.id（0.1.6 chain 语义）` +
							` → 补 id="${patched.id}" 重试（list 语义）`,
					);
					slotsCompat.patched += 1;
					return original.call(this, patched, component);
				}
			};
			Object.defineProperty(wrapped, SLOTS_MARK, { value: true, enumerable: false });
			return wrapped;
		}

		/** P8 安装状态（进诊断面）。 */
		const slotsCompat = {
			/** 2026-09-23 · V1 补救面（failed entry 一次性重试） */
			retryScheduled: false,
			retryDone: false,
			retryReason: null,
			retried: [],
			retriedIds: new Set(),
			retryErrors: [],
			installed: false,
			patched: 0,
			reason: null,
			kinds: {},
			/** 2026-09-23 · V17 修复面：撞名自愈命中数（0 = 无人被本层抢注撞死） */
			healedCollisions: null,
			/** V17 v5：被自愈唤醒的撞名受害者 id / 唤醒异常（留证用） */
			healedIds: [],
			healErrors: [],
			/** V17 v8：扫描次数 + 首次命中撞名距启动的毫秒数（判定是否赶在 boot 判定之前） */
			healPasses: 0,
			firstCollisionAt: null,
			/** V17 v7：本体产物探测取证（url/status/len/result/ms） */
			detectInfo: null,
			/** V17 v9：让 client-modules 重算失败清单的结果（修复「boot 判定先于自愈固化」） */
			modulesRetry: null,
			/** V17 v10：同步判据的取证（命中来源 / 未命中） */
			detectSource: null,
		};

		/** 只读探测某个槽的 kind（拿不到就返回 undefined，不影响任何判定）。 */
		function slotKindOf(slots, key) {
			try {
				if (typeof slots.spec === "function") {
					const spec = slots.spec(key);
					if (isObject(spec) && typeof spec.kind === "string") return spec.kind;
				}
				if (typeof slots.entries === "function") {
					// entries() 不暴露 kind；仅作为「槽已声明」的存在性信号
					const rows = slots.entries(key);
					if (Array.isArray(rows)) return "declared";
				}
			} catch {
				/* 探测失败不参与判定 */
			}
			return undefined;
		}

		/**
		 * 安装 P8 适配：在浏览器 ctx 的 slots 服务实例上装一个自有 register。
		 *
		 * 为什么用 defineProperty 而不是赋值：`register` 定义在
		 * SlotRegistry.prototype 上（slots/index.js:1788），实例自有属性才能覆盖它；
		 * 同时该判别方式与宿主侧的「属性归属让位」保持一致 —— 若本层已被包装过
		 * （Symbol 标记）则让位，避免热重载后叠加多层包装。
		 */
				/** 补救延迟：等本轮 apply 全部落地，再扫 failed fiber。 */
		const RETRY_DELAY_MS = 600;

		/**
		 * P8 补救（2026-09-23 · 交接书 §5 V1 候选解法①）：对「包装装上之前就已 apply 失败」的
		 * 客户端 entry 做**一次性**重试。
		 *
		 * 背景（源码实证）：客户端插件的 apply 顺序 = boot manifest 的 `modules` 序（shell 逐个
		 * prefetch → import → loader.create，apply 发生在 loader.create），而协议层排最后 —— 它在
		 * 装上 slots 包装时，早于它的 legacy 注册已经抛错并把 fiber 打成 FAILED，且那次注册**不可回放**
		 * （options 只在调用栈里）。
		 *
		 * 但客户端 cordis 自带恢复路径：FAILED fiber 可以 `entry.fiber.update(config)` 重试
		 * （见 dsh-client-modules/lib/client.js 的 reconcile 分支）。插件重新 apply 时包装已在位，
		 * legacy 注册会被补 id 后接受 → UI 元素回来。
		 *
		 * 严格限流：全局只跑一轮 · 每 entry 一次 · 延后执行 · 全程 try/catch，异常一律不外泄。
		 */
		function scheduleFailedEntryRetry(ctx) {
			if (slotsCompat.retryScheduled || slotsCompat.retryDone) return;
			slotsCompat.retryScheduled = true;
			const run = () => {
				slotsCompat.retryScheduled = false;
				slotsCompat.retryDone = true;
				let loader;
				try {
					loader = ctx && typeof ctx.get === "function" ? ctx.get("loader") : undefined;
				} catch {
					loader = undefined;
				}
				if (!loader && ctx) loader = ctx.loader;
				if (!loader || typeof loader.entries !== "function") {
					slotsCompat.retryReason = "loader 不可用";
					return;
				}
				let entries = [];
				try {
					entries = Array.from(loader.entries());
				} catch (err) {
					slotsCompat.retryReason = describeError(err);
					return;
				}
				for (const entry of entries) {
					try {
						const fiber = entry && entry.fiber;
						if (!fiber) continue;
						const state = fiber.state;
						const failed = state === "failed" || state === 3 || (typeof state === "string" && /fail/i.test(state));
						if (!failed) continue;
						const id = (entry && entry.id) || (entry && entry.options && entry.options.name) || "unknown";
						if (slotsCompat.retriedIds.has(id)) continue;
						slotsCompat.retriedIds.add(id);
						fiber.update(entry.options && entry.options.config);
						slotsCompat.retried.push(id);
						log(`P8 补救：entry "${id}" 曾 apply 失败，已触发一次重试（包装此时已在位）`, "warn");
					} catch (err) {
						slotsCompat.retryErrors.push(`${(entry && entry.id) || "unknown"}: ${describeError(err)}`);
					}
				}
			};
			try {
				if (typeof setTimeout === "function") setTimeout(run, RETRY_DELAY_MS);
				else run();
			} catch {
				run();
			}
		}

		function installSlotsCompat(ctx) {
			let slots;
			try {
				slots = ctx.get ? ctx.get("slots") : ctx?.slots;
			} catch {
				slots = undefined;
			}
			if (!slots || typeof slots.register !== "function") {
				slotsCompat.reason = "slots 服务不可用";
				return false;
			}
			if (slots.register[SLOTS_MARK] === true) {
				slotsCompat.installed = true;
				slotsCompat.reason = "已安装（本代或上一代）";
				return true;
			}
			try {
				Object.defineProperty(slots, "register", {
					value: wrapSlotsRegister(slots.register),
					writable: true,
					configurable: true,
					enumerable: false,
				});
				slotsCompat.installed = true;
				slotsCompat.reason = null;
				slotsCompat.kinds["conversation.chat.turnTail"] = slotKindOf(slots, "conversation.chat.turnTail");
				log(
					"slots.register 兼容面已安装（P8：0.1.6 chain 语义注册 → 0.1.7 list 槽自动补 id）" +
						`${slotsCompat.kinds["conversation.chat.turnTail"] ? ` · turnTail kind=${slotsCompat.kinds["conversation.chat.turnTail"]}` : ""}`,
				);
				return true;
			} catch (err) {
				slotsCompat.reason = `安装失败：${describeError(err)}`;
				log(`slots.register 兼容面安装失败：${slotsCompat.reason}`, "warn");
				return false;
			}
		}

		/**
		 * 等 slots 服务就绪后安装。用 ctx.inject（服务可用即回调）而不是把 slots
		 * 写进 inject —— 后者会让本层在 slots 缺席的宿主上整体不 apply，
		 * 连带把 settingsScope 一起丢掉，那才是真正不可接受的退化。
		 */
		function installSlotsCompatWhenReady(ctx) {
			if (typeof ctx.inject === "function") {
				try {
					ctx.inject(["slots"], (slotsCtx) => {
						try {
							installSlotsCompat(slotsCtx);
						scheduleFailedEntryRetry(slotsCtx);
						} catch (err) {
							slotsCompat.reason = describeError(err);
						}
					});
					return;
				} catch {
					/* 降级为立即尝试 */
				}
			}
			installSlotsCompat(ctx);
			scheduleFailedEntryRetry(ctx);
		}

		/** 零外部依赖：本模块不 require 任何包，故不声明客户端模块依赖。 */
		const inject = [];

		/** 最近一次 apply 的客户端 ctx（仅用于诊断面手动重试，不挂到全局）。 */
		let lastCtx = null;

		/**
		 * 动态判据：settingsScope 此刻是否已在本体侧注册（V17 修复用）。
		 */
		function settingsScopeAlreadyProvided(ctx) {
			try {
				const existing = typeof ctx.get === "function" ? ctx.get("settingsScope") : undefined;
				return existing !== undefined && existing !== null;
			} catch {
				return false;
			}
		}

		/** 本体 settings 包（settingsScope 的潜在自提供方）。 */
		const HOST_SETTINGS_PKG = "@deepseek-ai/dsh-client-ui-settings";
		/**
		 * 本体「自提供 settingsScope」的产物指纹（v7 核心判据）。
		 *
		 * 0.1.6-alpha.2：该包 lib/client.js 有 `super(ctx, "settingsScope")` ⇒ 命中。
		 * 0.1.7-alpha.1：改为 `super(ctx, "configForms")`，无该串 ⇒ 不命中。
		 *
		 * 这是**能力判据**（读本体产物内容），既不是版本号绑定，也不是 v1 那种
		 * 「包名存在」判据 —— v1 正是栽在「包存在 ≠ 服务存在」上。
		 */
		const HOST_PROVIDES_SETTINGS_SCOPE_RE =
			/super\(\s*ctx\s*,\s*["']settingsScope["']|provide\(\s*["']settingsScope["']/;
		/** 探测超时：只影响「能否提前让位」，超时即退回撞名自愈兜底。 */
		const DETECT_TIMEOUT_MS = 2500;
		const V7_CACHE_KEY = "dsh-protocol-layer.hostProvidesSettingsScope";

		/** 读「本体自提供」结论缓存（按 boot rev 失效）。 */
		function readHostProvideCache(rev) {
			try {
				const raw = globalThis.localStorage && globalThis.localStorage.getItem(V7_CACHE_KEY);
				if (!raw) return null;
				const parsed = JSON.parse(raw);
				return parsed && parsed.rev === rev ? parsed.value : null;
			} catch {
				return null;
			}
		}
		/** 写缓存：下一轮加载即可走「不注册」快路径，彻底零撞名。 */
		function writeHostProvideCache(rev, value) {
			try {
				if (!rev || typeof globalThis.localStorage === "undefined") return;
				globalThis.localStorage.setItem(V7_CACHE_KEY, JSON.stringify({ rev, value }));
			} catch {
				/* 缓存失败不影响主功能 */
			}
		}
		/**
		 * v7 注册期探测：拿 boot manifest 里本体 settings 包的 client 产物，判断本体是否自提供 settingsScope。
		 *
		 * 为什么必须赶在「撞名之前」：0.1.6 实测 —— 撞名后即使 fiber 层被自愈修好（v5：notActive 空、
		 * settingsScopeLive true），**UI 也不会挂载**，因为客户端 boot 的失败判定先于自愈且不可逆
		 * （二次加载结果逐字相同）。所以要么不撞，要么 UI 就是坏的。
		 */
		function detectHostProvidesSettingsScope() {
			return new Promise((resolve) => {
				try {
					const boot = globalThis.__DSH_BOOT__;
					const entries = (boot && boot.entries) || [];
					const target = entries.find(
						(e) => e && (e.id === HOST_SETTINGS_PKG || String(e.id || "").startsWith(HOST_SETTINGS_PKG + "/")),
					);
					const url = target && target.url;
					if (!url || typeof fetch !== "function") return resolve(null);
					let done = false;
					const finish = (value) => {
						if (done) return;
						done = true;
						resolve(value);
					};
					const startedAt = Date.now();
					const note = (result, status, len) => {
						try {
							slotsCompat.detectInfo = {
								url: String(url).slice(0, 160),
								status: status === undefined ? null : status,
								len: len === undefined ? null : len,
								result: result,
								ms: Date.now() - startedAt,
							};
						} catch {
							/* 取证失败不影响主功能 */
						}
					};
					const timer = setTimeout(() => {
						note(null);
						finish(null);
					}, DETECT_TIMEOUT_MS);
					fetch(url, { credentials: "same-origin", cache: "force-cache" })
						.then((res) => {
							const status = res && res.status;
							return (res && res.ok ? res.text() : Promise.resolve(null)).then((text) => ({ status, text }));
						})
						.then(({ status, text }) => {
							clearTimeout(timer);
							const hit = text ? HOST_PROVIDES_SETTINGS_SCOPE_RE.test(text) : null;
							note(hit, status, text ? text.length : null);
							finish(hit);
						})
						.catch(() => {
							clearTimeout(timer);
							note(null);
							finish(null);
						});
				} catch {
					resolve(null);
				}
			});
		}

		/**
		 * V17 撞名自愈（批次 4 · 2026-09-23 · 隔离副本实测驱动）。
		 *
		 * 背景：本层客户端 `inject = []` ⇒ 不等任何服务、**立即 apply**；而 0.1.6 本体
		 * `@deepseek-ai/dsh-client-ui-settings` 的客户端要等 `remote` + `remote.settings`
		 * 才 apply。于是本层**先**注册 settingsScope 成功，本体包随后撞名抛错
		 *（cordis `provide()` 对同名服务无条件 throw）⇒ 该包自己 FAILED，连带它本该提供的
		 * `settingsSchema` 缺席，下游 4 个本体 settings 客户端 entry pending/failed，
		 * 页面报 "Failed to load plugins"。对照实测：移除本层后该家族全部正常。
		 *
		 * ⚠ 为什么不能靠"延迟注册"绕开（v3 尝试已证否）：**settingsScope 必须在消费者 apply
		 * 之前就位**。消费者一旦先 apply 并停在 pending，事后注册再调 `reflect.notify` 也
		 * 唤不醒它们 —— `notify` 的默认 isolate filter 不匹配；`fiber.update` 对 pending
		 * fiber 无效（0.1.7 实测：3 个 entry 等 6 秒仍 pending，notify 只刷到另外 11 个）。
		 * 故正解只能是「**早注册（维持旧行为）+ 撞名后自愈**」。
		 *
		 * 自愈判据是**行为性**的：「inject 里含 settingsScope 却处于 failed 的 entry」，
		 * 只可能是被本层抢注撞死的（本层自身不 failed）。命中即让位 + 唤醒它。
		 * 0.1.7 上无人撞名 ⇒ healed=0，零副作用（实测原件在 0.1.7 下 UI 完全正常）。
		 */
		function healSettingsScopeCollision(ctx, takeDispose) {
			/**
			 * v5 判据（2026-09-23 · 0.1.6 复验证否 v4 后修）：**撞名指纹**，不是 inject 白名单。
			 *
			 * v4 用「inject 含 settingsScope 且 failed」，结构上命不中真正的受害者 ——
			 * 被撞死的是**提供方** `@deepseek-ai/dsh-client-ui-settings`，其
			 * `inject = ["remote","remote.settings"]`（该包 client.js:1333）根本不含 settingsScope；
			 * v4 实测 healed=2 命中的是两个**消费方**（-general/-plugins），让位后它们反而先失去服务。
			 * v5 直接认 cordis 的撞名文本（`service "X" has been registered at <fiber>`，
			 * cordis/lib/index.js:813），与包名、inject 声明都无关。
			 */
			const settingsScopeCollisionText = (fiber) => {
				try {
					const err = fiber && fiber._error;
					if (!err) return null;
					const msg = String((err && err.message) || err);
					return /has been registered/i.test(msg) && /settingsScope/.test(msg) ? msg.slice(0, 200) : null;
				} catch {
					return null;
				}
			};
			const entryLabel = (entry, fiber) => {
				try {
					// loader entry 的人类可读名在 entry.options.name；entry.id 是内部短 id
					return String(
						(entry && entry.options && entry.options.name) ||
							(entry && (entry.name || entry.id)) ||
							(fiber && fiber.name) ||
							(fiber && fiber.uid) ||
							"?",
					);
				} catch {
					return "?";
				}
			};
			/** 重试时优先沿用 entry 自己的 config；取不到则退回该 fiber 上次的原始 config（避免把 config 写成 undefined）。 */
			const resolveEntryConfig = (entry, fiber) => {
				try {
					if (entry && entry.options && Object.prototype.hasOwnProperty.call(entry.options, "config")) return entry.options.config;
				} catch {
					/* 落到原 config */
				}
				return fiber && fiber._config;
			};
			/** 本体 settings 包要等 remote.settings 才 apply，失败时刻不确定 ⇒ 高频扫描，抢 boot 判定窗口。 */
			const COLLISION_HEAL_MS = 25;
			/** 6 秒后仍有必要扫的话降频，避免长期高频定时器。 */
			const COLLISION_HEAL_SLOW_MS = 200;
			const COLLISION_HEAL_FAST_MS = 6000;
			const COLLISION_HEAL_DEADLINE_MS = 15000;
			const healStartedAt = Date.now();
			let healed = 0;
			let released = false;
			let healedIds = [];
			let healErrors = [];
			let releasedAt = 0;
			let lastMirrorAt = 0;
			const awakenedConsumers = new Set();
			/** 单趟扫描：命中撞名受害者即让位 + 唤醒；已让位则顺带唤醒等 settingsScope 的消费方。 */
			const healPass = () => {
				try {
					slotsCompat.healPasses += 1;
					let loader;
					try {
						loader = ctx && typeof ctx.get === "function" ? ctx.get("loader") : undefined;
					} catch {
						loader = undefined;
					}
					if (!loader && ctx) loader = ctx.loader;
					if (!loader || typeof loader.entries !== "function") return;
					for (const entry of Array.from(loader.entries())) {
						try {
							const fiber = entry && entry.fiber;
							if (!fiber) continue;
							// v5 判据：只认撞名指纹 —— 受害者是「提供 settingsScope 的包」，
							// 它 inject 里没有该服务，任何 inject 白名单都必然漏掉它。
							const collisionMsg = settingsScopeCollisionText(fiber);
							if (!collisionMsg) continue;
							if (!released) {
								const disposer = takeDispose();
								if (typeof disposer === "function") disposer();
								released = true;
								releasedAt = Date.now();
								// 让位后诊断面必须如实反映：本层已不再提供 settingsScope
								exposeDiagnostics(false);
								// v9：fiber 恢复是异步的（update → _reload）⇒ 延迟一拍让 client-modules 重算失败清单。
								// 只触发一次：轮番 retry 会与 reconcile/publish 相互推动（实测把页面拖死）。
								setTimeout(() => {
									try {
										triggerModulesRetry();
									} catch {
										/* 重算失败不影响主功能 */
									}
								}, 600);
							}
							healed++;
							if (slotsCompat.firstCollisionAt === null) {
								slotsCompat.firstCollisionAt = Date.now() - healStartedAt;
							}
							healedIds.push(entryLabel(entry, fiber));
							fiber.update(resolveEntryConfig(entry, fiber));
						} catch {
							/* 单个 entry 失败不影响其他 */
						}
					}
					slotsCompat.healedCollisions = healed;
					slotsCompat.healedIds = healedIds.slice();
					slotsCompat.healErrors = healErrors.slice();
					if (healed > 0) {
						log(
							`V17 自愈：命中 ${healed} 个 settingsScope 撞名受害者 ⇒ 本层让位并唤醒：${healedIds.join(", ")}`,
							"warn",
						);
					}
					if (released) {
						// 已让位 ⇒ 把仍在等 settingsScope 的消费方也唤醒一次，让它们在正版服务回归后自动就绪。
						// 仅在本层确实撞过名时执行 ⇒ 0.1.7（无人撞名）上完全不触发。
						for (const entry of Array.from(loader.entries())) {
							try {
								const fiber = entry && entry.fiber;
								if (!fiber || fiber.state === 2) continue;
								const inj = fiber.inject || {};
								const wants = Array.isArray(inj)
									? inj.includes("settingsScope")
									: "settingsScope" in inj;
								if (!wants) continue;
								const label = entryLabel(entry, fiber);
								if (awakenedConsumers.has(label)) continue;
								awakenedConsumers.add(label);
								fiber.update(resolveEntryConfig(entry, fiber));
							} catch (err) {
								healErrors.push(String((err && err.message) || err).slice(0, 160));
							}
						}
					}
					// DOM 镜像节流：扫描是 25ms 级，镜像若也跟着每趟做会把主线程拖住（实测 evaluate 卡住）。
					const now = Date.now();
					if (now - lastMirrorAt > 500) {
						lastMirrorAt = now;
						mirrorProbeToDom();
					}
				} catch {
					/* 自愈失败不影响主功能 */
				}
			};
			// 首扫一次（覆盖「本层注册时本体包已 failed」），随后高频扫描至命中 / 超时。
			// 为什么必须高频（0.1.6 实测）：client-modules 的 reconcile 结束时会按 fiber state 记失败清单，
			// 只有在那次判定之前把被撞死的 fiber 拉回 ACTIVE，boot 才不会判失败 ⇒ UI 才会挂载。
			// v5 的 400ms 间隔赶不上这次判定，故压到 25ms（6 秒后降频）。
			const scheduleNext = () => {
				const elapsed = Date.now() - healStartedAt;
				if (elapsed > COLLISION_HEAL_DEADLINE_MS) return;
				const delay = elapsed < COLLISION_HEAL_FAST_MS ? COLLISION_HEAL_MS : COLLISION_HEAL_SLOW_MS;
				setTimeout(() => {
					try {
						healPass();
					} catch {
						/* 单次扫描失败不影响主功能 */
					}
					scheduleNext();
				}, delay);
			};
			try { healPass(); } catch { /* 首扫失败不影响主功能 */ }
			scheduleNext();
		}

		function apply(ctx) {
			lastCtx = ctx;
			let scopeDispose = null;
			const register = () => {
				try {
					// 已有人提供 ⇒ 让位（热重载 / 后到场景）
					if (settingsScopeAlreadyProvided(ctx)) {
						log("settingsScope 未提供（本体内已有可用实现，协议层让位）", "warn");
						exposeDiagnostics(false);
						return () => {};
					}
					// v7 快路径：上一轮已探明「本体自提供 settingsScope」⇒ 这一轮连注册都不做，零撞名。
					const bootRev = (globalThis.__DSH_BOOT__ && globalThis.__DSH_BOOT__.rev) || null;
					// v10 首选：同步读本体模块导出（零网络）。命中即不注册 ⇒ 撞名根本不发生 ⇒ boot 无失败 ⇒ UI 正常。
					try {
						if (moduleDeclaresSettingsScope(moduleSystemOf(ctx), HOST_SETTINGS_PKG) === true) {
							writeHostProvideCache(bootRev, true);
							log("V17 v10：本体模块导出声明自提供 settingsScope ⇒ 协议层不注册（零撞名）");
							exposeDiagnostics(false);
							return () => {};
						}
					} catch {
						/* 同步判据失败 ⇒ 继续走缓存 / 慢探测 / 撞名自愈 */
					}
					if (readHostProvideCache(bootRev) === true) {
						log("V17 v7：本体会自提供 settingsScope（已探明）⇒ 协议层不注册，零撞名");
						exposeDiagnostics(false);
						return () => {};
					}
					const dispose = ctx.provide("settingsScope", service, () => true);
					log("settingsScope 服务已提供（协议层重建 · 客户端侧 · 含宿主 bridge 数据面）");
					exposeDiagnostics(true);
					scopeDispose = typeof dispose === "function" ? dispose : null;
					// v7 慢路径：注册后立即并行探测本体产物；命中就抢在本体 apply 之前让位（零撞名 ⇒ boot 无失败 ⇒ UI 正常）。
					// 本体包必须等 remote + remote.settings 才 apply，而本地 fetch 只需几十毫秒 ⇒ 通常来得及。
					try {
						detectHostProvidesSettingsScope()
							.then((hostProvides) => {
								try {
									writeHostProvideCache(bootRev, hostProvides);
									if (hostProvides !== true) return;
									if (scopeDispose === null) return; // 已让位（撞名自愈先手）
									const d = scopeDispose;
									scopeDispose = null;
									if (typeof d === "function") d();
									exposeDiagnostics(false);
									log("V17 v7：本体 client 产物声明自提供 settingsScope ⇒ 协议层抢在其 apply 前让位（零撞名）");
								} catch {
									/* 探测后动作失败不影响主功能 */
								}
							})
							.catch(() => {});
					} catch {
						/* 探测失败不影响主功能 */
					}
					// V17：早注册维持旧行为（消费者必须在 apply 前拿到服务）；
					// 若这一手仍撞死了本体包（探测没赶上），撞名自愈兜底——让位并把本体包唤醒回来。
					healSettingsScopeCollision(ctx, () => {
						const d = scopeDispose;
						scopeDispose = null;
						return d;
					});
					return typeof dispose === "function" ? dispose : () => {};
				} catch (err) {
					// 最典型的原因：本体已经自己提供了 settingsScope —— 那就不需要协议层
					log(
						`settingsScope 未提供（本体内已有可用实现，协议层让位）：${describeError(err)}`,
						"warn",
					);
					exposeDiagnostics(false);
					return () => {};
				}
			};

			if (typeof ctx.effect === "function") {
				ctx.effect(register, "dsh-protocol-layer: settingsScope");
			} else {
				register();
			}

			// P8：slots 兼容面（独立于 settingsScope —— 它的成败不影响上面那条注册）
			try {
				installSlotsCompatWhenReady(ctx);
			} catch (err) {
				slotsCompat.reason = describeError(err);
			}
		}

		/** 本层 settingsScope 的注册状态（1 = 已提供，0 = 已让位/未提供）——DOM 镜像用。 */
		let settingsScopeProvidedFlag = null;

		/** 客户端 loader 句柄（只读探测）。 */
		function clientLoader() {
			try {
				const loader = lastCtx && typeof lastCtx.get === "function" ? lastCtx.get("loader") : undefined;
				if (loader && typeof loader.entries === "function") return loader;
				const alt = lastCtx && lastCtx.loader;
				return alt && typeof alt.entries === "function" ? alt : undefined;
			} catch {
				return undefined;
			}
		}

		/** 只读快照：客户端 loader 全量 entry 状态（不改任何状态）。 */
		function probeFibers() {
			try {
				const loader = clientLoader();
				if (!loader) return { error: "no-loader" };
				return Array.from(loader.entries()).map((entry) => {
					const fiber = entry && entry.fiber;
					let msg = null;
					try {
						msg = fiber && fiber._error ? String(fiber._error.message || fiber._error).slice(0, 200) : null;
					} catch {
						msg = null;
					}
					return {
						name: (entry && entry.options && entry.options.name) || (entry && entry.id) || "?",
						state: fiber ? fiber.state : null,
						error: msg,
						inject: fiber && fiber.inject ? Object.keys(fiber.inject) : [],
					};
				});
			} catch (err) {
				return { error: String(err).slice(0, 200) };
			}
		}

		/**
		 * 把诊断镜像到 `<html data-dsh-protocol-probe="…">`。
		 * 动机：无头浏览器（`--dump-dom`）读不到 globalThis，但读得到 DOM ⇒ 复验不必依赖交互式浏览器。
		 */
		function mirrorProbeToDom() {
			try {
				if (typeof document === "undefined" || !document.documentElement) return;
				const all = probeFibers();
				const payload = {
					settingsScopeProvided: settingsScopeProvidedFlag,
					settingsScopeLive: (() => {
						try {
							return !!(lastCtx && typeof lastCtx.get === "function" && lastCtx.get("settingsScope"));
						} catch {
							return null;
						}
					})(),
					healedCollisions: slotsCompat.healedCollisions,
					healedIds: slotsCompat.healedIds.slice(),
					healErrors: slotsCompat.healErrors.slice(),
					healPasses: slotsCompat.healPasses,
					firstCollisionAt: slotsCompat.firstCollisionAt,
					detectInfo: slotsCompat.detectInfo,
					modulesRetry: slotsCompat.modulesRetry,
					detectSource: slotsCompat.detectSource,
					notActive: Array.isArray(all) ? all.filter((row) => row.state !== 2) : all,
				};
				document.documentElement.setAttribute("data-dsh-protocol-probe", JSON.stringify(payload));
			} catch {
				/* 镜像失败不影响主功能 */
			}
		}

		/**
		 * v10：**同步**判据 —— 直接读客户端模块系统里本体 settings 包的模块导出源码，判断本体是否自提供 settingsScope。
		 *
		 * 为什么成立（源码实证）：
		 *   · client-modules 的 reconcile 是**顺序** for 循环（prefetch → import → create 每个 row），
		 *     协议层位于第 59 位 ⇒ 它 apply 时，前面 58 个 entry（含本体 settings 包）都已 import；
		 *   · ModuleSystem 用 `loadCache` 保留已 materialize 的模块导出
		 *     （dsh-client-modules/lib/client.js:611/641/658/685）。
		 * 于是这里零网络、零等待即可判定 —— 而 fetch 探测要 1266ms、撞名发生在 573ms，永远赶不上。
		 */
		/**
		 * 按名字在 reflect store 里找服务实例。
		 *
		 * 为什么不能用 `ctx.get(name)`：cordis 只允许 fiber 访问自己 `inject` 声明的服务，
		 * 而本层刻意 `inject = []`（必须最早 apply）⇒ `ctx.get("modules")` 恒为 undefined（实测）。
		 * store 的键是 isolate Symbol 而非字符串，所以只能遍历取值比对 `impl.name`。
		 */
		function findServiceByName(ctx, name) {
			try {
				// 注意：ctx 是 Proxy，未 inject 的属性访问会直接抛错
				//（实测 `cannot get property "modules" without inject`）⇒ 只碰 reflect。
				const store = ctx && ctx.reflect && ctx.reflect.store;
				if (!store) return null;
				for (const key of Reflect.ownKeys(store)) {
					const impl = store[key];
					if (impl && impl.name === name && impl.value) return impl.value;
				}
			} catch {
				/* 找不到就当没有 */
			}
			return null;
		}

		function moduleSystemOf(ctx) {
			try {
				const cm = findServiceByName(ctx, "modules");
				return cm && cm.modules ? cm.modules : null;
			} catch {
				return null;
			}
		}
		/** 返回 true（声明提供）/ false（已 materialize 但未声明）/ null（拿不到，交给慢路径）。 */
		function moduleDeclaresSettingsScope(mods, pkg) {
			try {
				if (!mods || !mods.loadCache || typeof mods.loadCache.get !== "function") return null;
				const record = mods.loadCache.get(pkg);
				const exported = record && record.exports;
				if (!exported) return null;
				for (const key of Object.keys(exported)) {
					const value = exported[key];
					if (typeof value !== "function") continue;
					let src = "";
					try {
						src = Function.prototype.toString.call(value);
					} catch {
						continue;
					}
					if (HOST_PROVIDES_SETTINGS_SCOPE_RE.test(src)) {
						slotsCompat.detectSource = `module-export:${pkg}#${key}`;
						return true;
					}
				}
				slotsCompat.detectSource = `module-export:${pkg}:no-declaration`;
				return false;
			} catch {
				return null;
			}
		}

		/**
		 * v9：让 client-modules 重算失败清单。
		 *
		 * 为什么需要：0.1.6 实测 —— 撞名（573ms）后 fiber 能在 25ms 内被自愈救回（notActive 空），
		 * 但 **boot 的失败判定更早且不可逆**：client-modules 在自己那轮 reconcile 结束时按 fiber state
		 * 记下 failures 并 publish，UI 据此渲染错误页 ⇒ 横幅在、UI 不挂载；之后再无人重算。
		 *
		 * `ClientModuleSystem` 以 `modules` 服务暴露（dsh-client-modules/lib/client.js:782
		 * `ctx.reflect.provide("modules", modules)`），其 `retry()`（同文件 :287）= 重新 reconcile +
		 * 重新 publish，正是把「已修好的 fiber 状态」反馈给 UI 的官方路径。
		 */
		let modulesRetryCount = 0;
		function triggerModulesRetry() {
			try {
				const mods = findServiceByName(lastCtx, "modules");
				if (!mods || typeof mods.retry !== "function") {
					slotsCompat.modulesRetry = "no-modules-service";
					return;
				}
				modulesRetryCount += 1;
				Promise.resolve(mods.retry())
					.then(() => {
						slotsCompat.modulesRetry = `ok#${modulesRetryCount}`;
					})
					.catch((err) => {
						slotsCompat.modulesRetry = `err#${modulesRetryCount}:${String((err && err.message) || err).slice(0, 100)}`;
					});
			} catch (err) {
				slotsCompat.modulesRetry = `throw:${String(err).slice(0, 100)}`;
			}
		}

		/** 验收用的最小诊断面：浏览器控制台里读 __dshProtocolLayer__ 即可确认本层是否到位。 */
		function exposeDiagnostics(provided) {
			settingsScopeProvidedFlag = provided ? 1 : 0;
			mirrorProbeToDom();
			try {
				globalThis.__dshProtocolLayer__ = {
					version: PROTOCOL_LAYER_VERSION,
					side: "client",
					settingsScopeProvided: provided,
					readyNamespaces: Array.from(readyNamespaces),
					boundNamespaces: Array.from(boundNamespaces),
					/** P8：slot chain→list 适配面的安装状态与命中计数（getter：实时读取，非快照） */
					get slotsCompat() {
						return {
							installed: slotsCompat.installed,
						retryDone: slotsCompat.retryDone,
						retryReason: slotsCompat.retryReason,
						retried: slotsCompat.retried.slice(),
						retryErrors: slotsCompat.retryErrors.slice(),
							patched: slotsCompat.patched,
							reason: slotsCompat.reason,
							kinds: slotsCompat.kinds,
							/** V17 修复面：撞名自愈命中数 */
							healedCollisions: slotsCompat.healedCollisions,
							/** V17 v5：被唤醒的撞名受害者 id / 唤醒异常（留证） */
							healedIds: slotsCompat.healedIds.slice(),
							healErrors: slotsCompat.healErrors.slice(),
							/** V17 v8：扫描次数 + 首次命中撞名的时刻（ms，自启动） */
							healPasses: slotsCompat.healPasses,
							firstCollisionAt: slotsCompat.firstCollisionAt,
							/** V17 v7：本体产物探测取证 */
							detectInfo: slotsCompat.detectInfo,
							/** V17 v9：client-modules 重算失败清单的结果 */
							modulesRetry: slotsCompat.modulesRetry,
							/** V17 v10：同步判据取证 */
							detectSource: slotsCompat.detectSource,
						};
					},
					/** 自愈入口：让所有活着的 scope（或指定 namespace）重读一次宿主 bridge。 */
					reload: (namespace) => {
						const targets =
							namespace === undefined
								? Array.from(liveScopes.values())
								: [liveScopes.get(namespace)].filter((fn) => typeof fn === "function");
						return Promise.all(
							targets.map((fn) => Promise.resolve(fn()).catch(() => {})),
						);
					},
					/** 手动重试安装 slots 兼容面（诊断用；服务晚到时可用） */
					installSlotsCompat: () => (lastCtx ? installSlotsCompatWhenReady(lastCtx) : false),
					/** V17 v5 复验探针：客户端 loader 全量 entry 状态（只读，不改任何状态） */
					probeFibers,
					/** 同上，只列非 active（failed/pending）——复验一眼看结论 */
					probeNotActive: () => {
						const all = probeFibers();
						return Array.isArray(all) ? all.filter((row) => row.state !== 2) : all;
					},
					/** 立即刷新 DOM 镜像（headless 复验用） */
					mirrorProbe: mirrorProbeToDom,
					/** 当前 settingsScope 是否真的在册（true = 本层已让位且另有提供方） */
					get settingsScopeLive() {
						try {
							return !!(lastCtx && typeof lastCtx.get === "function" && lastCtx.get("settingsScope"));
						} catch {
							return null;
						}
					},
				};
			} catch {
				// 诊断面失败不影响主功能
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
