export declare const GEN_BEGIN = "# >>> GENERATED:dsh-super-injector BEGIN v1 (writer-owned; do not edit)";
export declare const GEN_END = "# <<< GENERATED:dsh-super-injector END v1";
export interface PatchRow {
    id: string;
    /** 条目上方的 `#` 行注记（不含 `#` 前缀，已 trim）。 */
    note: string[];
    /** `- id:` 行之后的缩进子行，原样保留。 */
    body: string[];
}
export interface SegmentState {
    stamp: string | null;
    rows: PatchRow[];
}
export interface EntryBlock {
    id?: string;
    /** 该块首行的缩进宽度。 */
    indent: number;
    /** 是否"根层条目"（根层 = 列 0；insert 块内 = insert 的直接子层）。 */
    entry: boolean;
    /** 是否位于 `insert:` 块内（insert 子层才是"真加载器条目"）。 */
    inInsert: boolean;
    lines: string[];
}
/** 把整份文本拆成 [人工段, 生成段]。生成段不存在时 segment=null。 */
export declare function splitSegments(text: string): {
    manual: string;
    segment: string | null;
    unterminated: boolean;
};
export declare function parseSegment(segment: string | null): SegmentState;
/** 规范形渲染（幂等）：按 id 升序、同 id 后写覆盖前写、不留空行。 */
export declare function renderSegment(state: SegmentState): string;
/**
 * 把 patch 文本切成块，并标出哪些是**根层条目**。
 *
 * 旧实现（2026-11 之前）用 /^\s*- id:/ 当块首，把 preset 内层条目也当根层，
 * 于是 writePatch 的去重会把 7 套 preset 的重复工具条目并成 1 套
 * （实测 351 行 → 159 行、字节 −58%）。这里按"根层"判定：
 *   · 不在 insert 块内：列 0 的 `- id:` 是根层条目；
 *   · 在 insert 块内：insert 的直接子层（缩进 > insert 的缩进，且取该块内
 *     遇到的第一种缩进）是根层条目，更深的 `- id:` 属于父条目正文。
 *
 * 不变量：`blocks.map(b => b.lines.join('\n')).join('\n') === text`。
 */
export declare function extractEntryBlocks(text: string): EntryBlock[];
export declare function renderBlocks(blocks: EntryBlock[]): string;
/** 兼容旧签名：`{ id?, text }` 列表（text 用 '\n' 连接，块间不粘连）。 */
export declare function extractPatchBlocks(content: string): Array<{
    id?: string;
    text: string;
}>;
/**
 * 去重：**只对 `insert:` 的直接子条目**做（同 id 保留最后一条）。
 *
 * 为什么不能对列 0 的条目去重：列 0 的 `- id:` 是 **patch 行**（覆盖/禁用某条已有
 * entry），不是新 entry——同 id 多次出现是分层语义（后写覆盖先写），删掉会连带
 * 丢掉只在前一条里声明的 `name`。实测本机 web profile 的 `remote-web-ui` 就是
 * 这种两层结构（L113 带 name、L138 带 config）。
 * 真正会触发 `duplicate loader entry id` 的只有 insert 子层（那才是新建 entry）。
 * 列 0 的同 id 只作为 `topLevelDuplicates` 报告给调用方，不自动删。
 */
export declare function dedupeEntries(text: string): {
    text: string;
    dropped: string[];
    topLevelDuplicates: string[];
};
/**
 * 把调用方给的 appendText 解析成条目行。
 * 调用方只传"单条 + 一条注记"的形态（实测 2 处调用点都是），
 * 但这里按通用规则取**最浅缩进的 `- id:`** 为条目，其余缩进行归 body。
 */
export declare function parseEntryText(appendText: string): PatchRow[];
export declare function isEmptyish(text: string): boolean;
/** 合并行（同 id 后写覆盖前写）。 */
export declare function mergeRows(state: SegmentState, rows: PatchRow[]): SegmentState;
/**
 * 追加/覆盖条目，只改生成段。
 * @returns 新文本；若内容未变返回原文本（调用方据此判断"没发生写入"）。
 */
export declare function upsertRows(text: string, rows: PatchRow[], stamp?: string | null): string;
/** 删除条目（生成段空了就连段一起删掉，人工段逐字节复原）。 */
export declare function removeRows(text: string, ids: string[], stamp?: string | null): string;
/** heal 心跳：只改 stamp（内容变化即足以触发 include.refresh）。 */
export declare function touchSegment(text: string, reason: string): string;
/**
 * 跨进程互斥（同步）。锁文件 `<file>.injector.lock`，`wx` 创建，
 * 超过 15s 或持有者 pid 已死则接管。
 */
export declare function withPatchLock<T>(patchFile: string, fn: () => T, timeoutMs?: number): T;
/** 原子写：同目录 tmp + rename，权限沿用 0600。 */
export declare function atomicWrite(file: string, text: string): void;
export interface PatchWriterDeps {
    /** profile 的 node_modules 路径（patch 文件是它的兄弟）。 */
    profileNodeModules: string;
    /** 审计回调（写入 `self-heal.log`），可缺省。 */
    audit?: (event: string, detail: string) => void;
}
export declare function patchFilePath(profileNodeModules: string): string;
/** 读 → 变换 → 锁内原子写。返回是否真的发生写入。 */
export declare function applyFileWrite(profileNodeModules: string, transform: (text: string) => string, deps?: PatchWriterDeps): boolean;
