/**
 * patch-core —— `cordis.patch.yml` 的单一写者核心（T6）。
 *
 * 为什么单独成模块：
 *   写盘逻辑原来散在 `index.ts` 的三个闭包里（writePatch / touchPatch / dev_fix_patch），
 *   依赖 `profileNodeModules` 与 ctx，无法在宿主之外验证。抽出来之后：
 *     · 纯函数可被测试驱动直接调用（不需要起宿主）；
 *     · 写盘动作只有 `applyFileWrite` 一个出口，改成原子写只改一处；
 *     · 格式（生成段）在校验器 patch-verify.mjs 里有一份**独立实现**做 oracle。
 *
 * 三条不变量（对应 patch-verify.mjs）：
 *   ① 人工段（生成段以外）逐字节不变 —— 本模块只改 `# >>> GENERATED` 段
 *   ② 顶层 `- id:` 行数与集合不变 —— 切块器必须缩进感知（只认根层条目）
 *   ③ 生成段可重复生成 —— render(parse(seg)) 幂等，写者"全量重算"而非"增量追加"
 *
 * 生成段格式（与校验器共同遵守）：
 *   # >>> GENERATED:dsh-super-injector BEGIN v1 (writer-owned; do not edit)
 *   # generated-at: <ISO> (<reason>)
 *   [# 行注记]
 *   - id: <id>
 *   <该条目的缩进子行，原样保留>
 *   # <<< GENERATED:dsh-super-injector END v1
 *   规范形：条目按 id 升序、无空行；段紧随人工段（不加分隔空行），
 *   这样"删掉整段"就能逐字节还原人工段。
 */
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, } from 'node:fs';
import { basename, dirname, join } from 'node:path';
export const GEN_BEGIN = '# >>> GENERATED:dsh-super-injector BEGIN v1 (writer-owned; do not edit)';
export const GEN_END = '# <<< GENERATED:dsh-super-injector END v1';
const BEGIN_RE = /^[ \t]*# >>> GENERATED:dsh-super-injector BEGIN v1\b[^\n]*$/m;
const END_RE = /^[ \t]*# <<< GENERATED:dsh-super-injector END v1\b[^\n]*$/m;
const STAMP_RE = /^[ \t]*# generated-at:[ \t]?(.*)$/;
/* ────────────────────────── 段切分 ────────────────────────── */
/** 把整份文本拆成 [人工段, 生成段]。生成段不存在时 segment=null。 */
export function splitSegments(text) {
    const m = BEGIN_RE.exec(text);
    if (m === null)
        return { manual: text, segment: null, unterminated: false };
    const beginAt = m.index;
    const rest = text.slice(beginAt);
    const e = END_RE.exec(rest);
    if (e === null)
        return { manual: text, segment: null, unterminated: true };
    const endAt = beginAt + e.index + e[0].length;
    const afterEnd = text[endAt] === '\n' ? endAt + 1 : endAt;
    return { manual: text.slice(0, beginAt) + text.slice(afterEnd), segment: text.slice(beginAt, afterEnd), unterminated: false };
}
/* ────────────────────────── 段解析 / 渲染 ────────────────────────── */
export function parseSegment(segment) {
    if (segment === null)
        return { stamp: null, rows: [] };
    const lines = segment.split('\n');
    let stamp = null;
    const rows = [];
    let cur = null;
    let pending = [];
    let seenBegin = false;
    for (const line of lines) {
        if (BEGIN_RE.test(line)) {
            seenBegin = true;
            continue;
        }
        if (END_RE.test(line))
            continue;
        const st = STAMP_RE.exec(line);
        if (st !== null && stamp === null) {
            stamp = st[1].trim() === '' ? null : st[1].trim();
            continue;
        }
        if (!seenBegin)
            continue;
        const idm = /^[ \t]*-\s+id:\s*["']?([^"'\s#]+)["']?[ \t]*$/.exec(line);
        if (idm !== null) {
            if (cur !== null)
                rows.push(cur);
            cur = { id: idm[1], note: pending, body: [] };
            pending = [];
            continue;
        }
        if (cur !== null) {
            if (cur.body.length === 0 && /^[ \t]*#/.test(line))
                cur.note.push(line.trim().replace(/^#+\s*/, '').trim());
            else
                cur.body.push(line);
            continue;
        }
        if (/^[ \t]*#/.test(line))
            pending.push(line.trim().replace(/^#+\s*/, '').trim());
    }
    if (cur !== null)
        rows.push(cur);
    return { stamp, rows };
}
/** 规范形渲染（幂等）：按 id 升序、同 id 后写覆盖前写、不留空行。 */
export function renderSegment(state) {
    const byId = new Map();
    for (const r of state.rows)
        byId.set(r.id, r);
    const sorted = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const out = [GEN_BEGIN];
    if (state.stamp !== null && state.stamp !== '')
        out.push(`# generated-at: ${state.stamp}`);
    for (const r of sorted) {
        const note = r.note.map((n) => n.replace(/^#+\s*/, '').trim()).filter((n) => n !== '');
        if (note.length > 0)
            out.push(`# ${note.join(' ')}`);
        out.push(`- id: ${r.id}`);
        for (const line of r.body)
            if (line.trim() !== '')
                out.push(line);
    }
    out.push(GEN_END);
    return out.join('\n') + '\n';
}
/* ────────────────────────── 切块（缩进感知）────────────────────────── */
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
export function extractEntryBlocks(text) {
    const lines = text.split('\n');
    const blocks = [];
    let cur = null;
    let insertIndent = null;
    let entryIndent = null;
    const flush = () => {
        if (cur !== null)
            blocks.push(cur);
        cur = null;
    };
    const push = (line, indent, entry = false) => {
        flush();
        cur = { indent, entry, inInsert: insertIndent !== null, lines: [line] };
    };
    const attach = (line) => {
        if (cur !== null)
            cur.lines.push(line);
        else
            blocks.push({ indent: 0, entry: false, inInsert: insertIndent !== null, lines: [line] });
    };
    for (const line of lines) {
        const blank = line.trim() === '';
        const indent = line.length - line.trimStart().length;
        // insert 块结束判定：出现缩进 ≤ insert 的非空行 → 回到根层
        if (!blank && insertIndent !== null && indent <= insertIndent) {
            insertIndent = null;
            entryIndent = null;
        }
        const mInsert = /^([ \t]*)-\s+insert\s*:/.exec(line);
        if (mInsert !== null) {
            insertIndent = mInsert[1].length;
            entryIndent = null;
            push(line, insertIndent, false);
            continue;
        }
        const mId = /^([ \t]*)-\s+id:\s*["']?([^"'\s#]+)["']?[ \t]*$/.exec(line);
        if (mId !== null) {
            const ind = mId[1].length;
            if (insertIndent === null) {
                if (ind === 0) {
                    push(line, ind, true);
                    cur.id = mId[2];
                }
                else
                    attach(line);
                continue;
            }
            if (entryIndent === null && ind > insertIndent)
                entryIndent = ind;
            if (entryIndent !== null && ind === entryIndent) {
                push(line, ind, true);
                cur.id = mId[2];
            }
            else
                attach(line);
            continue;
        }
        if (cur !== null && (blank || indent > cur.indent)) {
            attach(line);
            continue;
        }
        if (blank) {
            attach(line);
            continue;
        }
        push(line, indent, false);
    }
    flush();
    return blocks;
}
export function renderBlocks(blocks) {
    return blocks.map((b) => b.lines.join('\n')).join('\n');
}
/** 兼容旧签名：`{ id?, text }` 列表（text 用 '\n' 连接，块间不粘连）。 */
export function extractPatchBlocks(content) {
    return extractEntryBlocks(content).map((b) => ({ id: b.id, text: b.lines.join('\n') }));
}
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
export function dedupeEntries(text) {
    const blocks = extractEntryBlocks(text);
    const lastIndex = new Map();
    blocks.forEach((b, i) => {
        if (b.entry && b.inInsert && b.id !== undefined)
            lastIndex.set(b.id, i);
    });
    const dropped = [];
    const kept = blocks.filter((b, i) => {
        if (!b.entry || b.id === undefined)
            return true;
        if (!b.inInsert)
            return true;
        if (lastIndex.get(b.id) === i)
            return true;
        dropped.push(b.id);
        return false;
    });
    const seen = new Set();
    const dupTop = [];
    for (const b of blocks) {
        if (!b.entry || b.inInsert || b.id === undefined)
            continue;
        if (seen.has(b.id))
            dupTop.push(b.id);
        seen.add(b.id);
    }
    return { text: renderBlocks(kept), dropped: [...new Set(dropped)], topLevelDuplicates: [...new Set(dupTop)] };
}
/* ────────────────────────── 追加条目的解析 ────────────────────────── */
/**
 * 把调用方给的 appendText 解析成条目行。
 * 调用方只传"单条 + 一条注记"的形态（实测 2 处调用点都是），
 * 但这里按通用规则取**最浅缩进的 `- id:`** 为条目，其余缩进行归 body。
 */
export function parseEntryText(appendText) {
    const rows = [];
    let cur = null;
    let pending = [];
    for (const raw of appendText.split('\n')) {
        const line = raw.replace(/\r$/, '');
        const idm = /^([ \t]*)-\s+id:\s*["']?([^"'\s#]+)["']?[ \t]*$/.exec(line);
        if (idm !== null) {
            if (cur !== null)
                rows.push(cur);
            cur = { id: idm[2], note: pending, body: [] };
            pending = [];
            continue;
        }
        if (cur !== null) {
            if (line.trim() !== '')
                cur.body.push(line);
            continue;
        }
        if (/^[ \t]*#/.test(line)) {
            const note = line.trim().replace(/^#+\s*/, '').trim();
            if (note !== '')
                pending.push(note);
        }
    }
    if (cur !== null)
        rows.push(cur);
    return rows;
}
/* ────────────────────────── 写（唯一出口）────────────────────────── */
export function isEmptyish(text) {
    const stripped = text
        .replace(/^[ \t]*#.*$/gm, '')
        .replace(/^[ \t]*\[[ \t]*\][ \t]*$/gm, '')
        .trim();
    return stripped === '';
}
/** `[]` 占位条目化：整份只剩占位数组时，把它注释掉，否则会和条目形成两个顶层值。 */
function placeholderToComment(manual) {
    return manual.replace(/^([ \t]*)\[[ \t]*\][ \t]*$/m, '$1# []');
}
/** 合并行（同 id 后写覆盖前写）。 */
export function mergeRows(state, rows) {
    const byId = new Map();
    for (const r of state.rows)
        byId.set(r.id, r);
    for (const r of rows)
        byId.set(r.id, r);
    return { stamp: state.stamp, rows: [...byId.values()] };
}
/**
 * 追加/覆盖条目，只改生成段。
 * @returns 新文本；若内容未变返回原文本（调用方据此判断"没发生写入"）。
 */
export function upsertRows(text, rows, stamp) {
    const { manual, segment } = splitSegments(text);
    const state = parseSegment(segment);
    const next = {
        stamp: stamp === undefined ? state.stamp : stamp,
        rows: mergeRows(state, rows).rows,
    };
    const segText = renderSegment(next);
    const base = isEmptyish(manual) ? (manual.trim() === '' ? '' : placeholderToComment(manual)) : manual;
    return base + segText;
}
/** 删除条目（生成段空了就连段一起删掉，人工段逐字节复原）。 */
export function removeRows(text, ids, stamp) {
    const { manual, segment } = splitSegments(text);
    const state = parseSegment(segment);
    const drop = new Set(ids);
    const rows = state.rows.filter((r) => !drop.has(r.id));
    const stampNext = stamp === undefined ? state.stamp : stamp;
    if (rows.length === 0 && (stampNext === null || stampNext === ''))
        return manual;
    return manual + renderSegment({ stamp: stampNext, rows });
}
/** heal 心跳：只改 stamp（内容变化即足以触发 include.refresh）。 */
export function touchSegment(text, reason) {
    const { manual, segment } = splitSegments(text);
    const state = parseSegment(segment);
    const clean = reason.replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
    const stamp = `${new Date().toISOString()}${clean === '' ? '' : ` (${clean})`}`;
    return (isEmptyish(manual) ? manual : manual) + renderSegment({ stamp, rows: state.rows });
}
/* ────────────────────────── 原子写 + 跨进程锁 ────────────────────────── */
function sleepSync(ms) {
    const sab = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(sab, 0, 0, ms);
}
function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (e) {
        return e.code === 'EPERM';
    }
}
/**
 * 跨进程互斥（同步）。锁文件 `<file>.injector.lock`，`wx` 创建，
 * 超过 15s 或持有者 pid 已死则接管。
 */
export function withPatchLock(patchFile, fn, timeoutMs = 5000) {
    const lock = `${patchFile}.injector.lock`;
    mkdirSync(dirname(lock), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    let fd = -1;
    for (;;) {
        try {
            fd = openSync(lock, 'wx', 0o600);
            writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
            break;
        }
        catch (e) {
            if (e.code !== 'EEXIST')
                throw e;
            try {
                const rec = JSON.parse(readFileSync(lock, 'utf8'));
                const stale = Date.now() - (rec.at ?? 0) > 15000 || !pidAlive(Number(rec.pid));
                if (stale) {
                    unlinkSync(lock);
                    continue;
                }
            }
            catch {
                try {
                    unlinkSync(lock);
                }
                catch {
                    /* 锁已被别人清掉 */
                }
                continue;
            }
            if (Date.now() > deadline)
                throw new Error(`patch lock timeout: ${lock}`);
            sleepSync(20);
        }
    }
    try {
        return fn();
    }
    finally {
        try {
            closeSync(fd);
        }
        catch {
            /* ignore */
        }
        try {
            unlinkSync(lock);
        }
        catch {
            /* ignore */
        }
    }
}
/** 原子写：同目录 tmp + rename，权限沿用 0600。 */
export function atomicWrite(file, text) {
    mkdirSync(dirname(file), { recursive: true });
    let mode = 0o600;
    try {
        mode = statSync(file).mode & 0o777;
    }
    catch {
        /* 新文件用默认 0600 */
    }
    // 用 basename 而不是 split('/')：Windows 路径（E:\...\cordis.patch.yml）不含 '/'，
    // split 后 pop 会拿到整条路径，拼出的 tmp 名带 ':' 与 '\'，在 Windows 上是非法文件名
    // → writeFileSync 抛错 → applyFileWrite 返回 false 被上层当成「无需写入」，patch 静默不落地。
    const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
    try {
        writeFileSync(tmp, text, { mode });
        renameSync(tmp, file);
    }
    catch (e) {
        try {
            unlinkSync(tmp);
        }
        catch {
            /* ignore */
        }
        throw e;
    }
}
export function patchFilePath(profileNodeModules) {
    return join(dirname(profileNodeModules), 'cordis.patch.yml');
}
/** 读 → 变换 → 锁内原子写。返回是否真的发生写入。 */
export function applyFileWrite(profileNodeModules, transform, deps = { profileNodeModules }) {
    const file = patchFilePath(profileNodeModules);
    try {
        return withPatchLock(file, () => {
            let before = '';
            try {
                before = readFileSync(file, 'utf8');
            }
            catch {
                before = '';
            }
            const after = transform(before);
            if (after === before)
                return false;
            atomicWrite(file, after);
            deps.audit?.('patch-write', `${file} ${before.length}B → ${after.length}B`);
            return true;
        });
    }
    catch (e) {
        deps.audit?.('patch-write-failed', `${file}: ${String(e).slice(0, 200)}`);
        return false;
    }
}
//# sourceMappingURL=patch-core.js.map