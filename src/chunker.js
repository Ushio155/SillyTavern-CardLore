/**
 * chunker.js —— 「分块转换」的纯函数层：长素材切段 → 逐段转换 → 本地合并回同一张卡
 *
 * 为什么需要它（背景）：整卡转换的输出与输入近似 1:1，而两条通道的输出预算都被 ST 写死
 * 8192 tokens ⇒ 超过约 1.2 万字的素材**注定**被截断（见 src/budget.js 的推导）。
 * 之前的可行解法只有「世界书补充」（抽取模式，输出是若干条目、与素材长度解耦），
 * 但它的产物是**世界书条目，不是角色卡**。想"把长设定集转成一整张卡"的人没有路可走。
 * 分块转换就是这条路：把素材按结构切成 ≤8000 字的段，逐段用同一个转换提示词跑，
 * 再把 N 份结果在本地合并成一份 —— 用户拿到的仍然是"一份插件格式文本"，
 * 下游（解析预览 / 应用 / 导出）一个字都不用改。
 *
 * 两条硬约束写在这里，改代码前先读：
 *  1) **本模块必须零 import。** 离线套件用 `data:` URL 加载它（data: URL 解析不了相对说明符），
 *     一旦引入 import，整套测试会直接加载失败。
 *  2) 合并判据必须与 `src/worldbook.js` 的 `normalizeEntryName` / `mergeEntryContent` **完全一致**
 *     （同名判定、整行去重）。这里是第二份实现，`chunk-guard.mjs` 的 H 组逐字对比两者的输出，
 *     任何一方漂移都会红 —— 没有那条对比，两份实现迟早各说各话。
 */

/** 每段目标字数：输出≈输入 1:1，还要留出字段名/关键词/条目头的余量，故取软阈值（12000）的一半 */
export const CHUNK_TARGET_CHARS = 6000;
/** 每段硬上限：单段超过它就可能又被截断，切块时绝不越过 */
export const CHUNK_MAX_CHARS = 8000;
/** 段数上限：再多就不是"分块转换"该干的活了（该用「世界书补充」按章节抽取） */
export const MAX_CHUNKS = 24;
/** 大纲总长上限（它只是给模型一个"这是第几段/讲什么"的定位，不是素材） */
export const OUTLINE_MAX_CHARS = 700;

/* ------------------------------------------------------------------ *
 * 一、切块
 * ------------------------------------------------------------------ */

/**
 * 素材是否**已经是插件格式**（含【角色卡】/【世界书】或条目头）。
 * 这类素材分块会让每一块都缺区块头/条目头，转换结果必然破结构 ——
 * 遇到它就不该走分块，直接提示用户用「解析预览」。
 */
function looksStructured(text) {
    return /^\s*[【\[]\s*(角色卡|角色书|世界书)\s*[】\]]\s*$/m.test(text)
        || /^\s*(?:#{2,4}\s*)?条目\s*[:：]/m.test(text);
}

/** 是否为代码围栏行（``` / ~~~） */
function isFenceLine(line) {
    return /^\s*(?:```|~~~)/.test(line);
}

/**
 * 把一段超长文本（> max）切成若干 ≤ max 的片段。
 * 优先在句末标点切（句号/问叹号 → 分号 → 逗号 → 空白），都没有才按字数硬切。
 *
 * 围栏安全：切点落在一个**未闭合的围栏**里时，给这一片补一个闭合围栏、给下一片补一个开启围栏 ——
 * 否则模型会看到一段"永远没结束的代码块"，后半段整体被当成代码内容吞掉
 * （v1.2.5 那次"整份结果换成素材碎片"的事故就是围栏边界判断出错，宁可多花这几行）。
 * @param {string} text 待切文本
 * @param {{max: number, target: number, notes: string[]}} ctx
 * @returns {string[]}
 */
function splitLong(text, { max, target, notes }) {
    const out = [];
    let rest = text;
    let guard = 0;
    while (rest.length > max) {
        if (++guard > 200) { out.push(rest); break; }   // 保险：绝不因切分逻辑出 bug 而挂死
        const window = rest.slice(0, target);
        let cut = -1;
        for (const re of [/[。！？!?…]+/g, /[；;]+/g, /[，,、]+/g, /\s+/g]) {
            let hit = -1;
            for (const m of window.matchAll(re)) hit = m.index + m[0].length;
            if (hit > target * 0.3) { cut = hit; break; }
        }
        if (cut < 0) { cut = target; notes.push('有一处切点落在正文中间（该段既没有标题也没有句读）'); }
        let piece = rest.slice(0, cut).replace(/\s+$/, '');
        rest = rest.slice(cut).replace(/^\s+/, '');
        // 围栏计数为奇数 ⇒ 切点在一个未闭合的围栏里，补一对围栏把两边都封好
        const fences = (piece.match(/^\s*(?:```|~~~)/gm) ?? []).length;
        if (fences % 2 === 1) {
            piece += '\n```';
            rest = '```\n' + rest;
            notes.push('有一处切点落在代码围栏内部，已给两侧补上围栏');
        }
        if (piece.trim()) out.push(piece);
    }
    if (rest.trim()) out.push(rest);
    return out;
}

/**
 * 按结构切块。
 *
 * 切点优先级：Markdown 标题 → 空行（段落）→ 句末标点 → 按字数硬切。
 * 绝不切进代码围栏内部（围栏里的空行与 `#` 都不算边界）。
 *
 * @param {string} text 素材全文
 * @param {{target?: number, max?: number}} [opts]
 * @returns {{chunks: {index: number, title: string, chars: number, text: string}[], outline: string, notes: string[], total: number, chars: number, structured: boolean}}
 */
export function splitIntoChunks(text, opts = {}) {
    // 下限 200：参数是内部用的，但绝不允许被传成"每段 3 个字"那种病态值
    const target = Math.max(200, Number(opts.target) || CHUNK_TARGET_CHARS);
    const max = Math.max(target, Number(opts.max) || CHUNK_MAX_CHARS);
    const source = String(text ?? '').replace(/\r\n/g, '\n');
    const notes = [];
    const chars = source.length;
    if (!source.trim()) {
        return { chunks: [], outline: '', notes: ['素材是空的'], total: 0, chars: 0, structured: false };
    }
    const structured = looksStructured(source);
    if (structured) {
        // 已经是插件格式：分块只会把区块头和条目头切散
        return {
            chunks: [{ index: 1, title: '', chars, text: source }],
            outline: '',
            notes: ['素材看起来已经是插件格式（含【角色卡】/【世界书】或「条目：」头），不需要分块转换'],
            total: 1,
            chars,
            structured: true,
        };
    }

    /* --- 1) 切成"不可再分的单元"（一个单元 ≤ max 字） --- */
    const units = [];          // {text, title}
    let section = '';          // 最近一次 Markdown 标题（给单元做定位）
    let buf = [];              // 当前段落的行
    let inFence = false;

    const pushUnit = (lines, title) => {
        const joined = lines.join('\n').replace(/\s+$/, '');
        if (!joined.trim()) return;
        for (const piece of splitLong(joined, { max, target, notes })) units.push({ text: piece, title });
    };

    for (const line of source.split('\n')) {
        if (isFenceLine(line)) {
            inFence = !inFence;
            buf.push(line);
            continue;
        }
        if (!inFence && /^#{1,6}\s+\S/.test(line)) {
            pushUnit(buf, section);
            buf = [];
            section = line.replace(/^#+\s*/, '').trim().slice(0, 40);
            buf.push(line);
            continue;
        }
        if (!inFence && !line.trim()) {
            pushUnit(buf, section);
            buf = [];
            continue;
        }
        buf.push(line);
    }
    pushUnit(buf, section);

    /* --- 2) 贪心装箱：装到 target 就起新的一段 --- */
    const chunks = [];
    let cur = null;
    for (const unit of units) {
        if (!cur) { cur = { lines: [unit.text], title: unit.title }; continue; }
        // 用量的是**最终拼接后**的长度（单元之间是两个换行），否则每多装一个单元就比 target 多 1 字
        const size = cur.lines.join('\n\n').length + 2 + unit.text.length;
        if (size <= target) { cur.lines.push(unit.text); continue; }
        chunks.push(cur);
        cur = { lines: [unit.text], title: unit.title };
    }
    if (cur) chunks.push(cur);

    const packed = chunks.map((c, i) => {
        const body = c.lines.join('\n\n');
        return {
            index: i + 1,
            title: c.title || String(c.lines[0] ?? '').replace(/^#+\s*/, '').slice(0, 20),
            chars: body.length,
            text: body,
        };
    });

    /* --- 3) 大纲：让每段知道自己在整份设定的哪个位置（纯函数确定性生成） --- */
    const outline = buildOutline(packed);
    if (packed.length > MAX_CHUNKS) {
        notes.push(`素材需要切成 ${packed.length} 段，超过上限 ${MAX_CHUNKS} 段：这么大的素材请用「世界书补充」按章节分段抽取`);
    }
    return { chunks: packed, outline, notes: [...new Set(notes)], total: packed.length, chars, structured };
}

/**
 * 段清单 → 给模型看的"全文大纲"。
 * 只给段号 + 该段的首个小标题/首句：它是定位用的，不是素材，所以硬压长度。
 * @param {{index: number, title: string, chars: number}[]} chunks
 * @returns {string}
 */
export function buildOutline(chunks) {
    const list = Array.isArray(chunks) ? chunks : [];
    if (list.length < 2) return '';
    const parts = [];
    let used = 0;
    for (const c of list) {
        const label = `${c.index}. ${c.title || '（无标题）'}（${Math.round(c.chars / 100) / 10} 千字）`;
        if (used + label.length > OUTLINE_MAX_CHARS) { parts.push(`…另有 ${list.length - parts.length} 段`); break; }
        used += label.length + 1;
        parts.push(label);
    }
    return parts.join('\n');
}

/* ------------------------------------------------------------------ *
 * 二、合并
 * ------------------------------------------------------------------ */

/** 名字归一化：判据必须与 worldbook.js 的 normalizeEntryName 完全一致（见文件头约束 2） */
const NAME_STRIP_RE = /[\s《》〈〉【】\[\]（）()「」『』"'“”‘’·・•,，.。:：;；!！?？\-—–_/\\|｜~～`+*]/g;
export function normalizeEntryName(s) {
    return String(s ?? '').replace(NAME_STRIP_RE, '').toLowerCase();
}

/**
 * 按行去重拼接两段内容（判据与 worldbook.js 的 mergeEntryContent 完全一致，见文件头约束 2）。
 * 只去重**整行同一**（折叠空白后）的行：措辞不同的两行是同一对象的两种说法，删哪一句都是丢信息。
 * @param {string} a 先前那一段
 * @param {string} b 后出现那一段
 * @returns {string}
 */
export function mergeLines(a, b) {
    const left = String(a ?? '');
    const right = String(b ?? '');
    if (!left.trim()) return right;
    if (!right.trim()) return left;
    const norm = s => s.replace(/\s+/g, ' ').trim();
    const seen = new Set(left.split('\n').map(norm).filter(Boolean));
    const extra = [];
    for (const line of right.split('\n')) {
        const key = norm(line);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        extra.push(line.replace(/\s+$/, ''));
    }
    const head = left.replace(/\s+$/, '');
    return extra.length ? `${head}\n${extra.join('\n')}` : head;
}

/** 卡面字段别名归一（与 parser/builder 的别名表同口径，只做合并分组用） */
const CARD_ALIAS = {
    姓名: '名称', 性格: '人格', 首条消息: '开场白', 开场节点: '开场白',
    备用开场白: '替代开场白', 世界观场景: '场景', 系统提示词: '系统提示',
    深度提示词: '深度提示', 创作者笔记: '作者注', 历史后指令: '后置历史指令',
};

/** 按段序拼接 + 整行去重的卡面字段（每段只写它那一段能支撑的部分） */
const CONCAT_KEYS = new Set([
    '描述', '人格', '系统提示', '深度提示', '作者注', '示例对话', '后置历史指令',
    '核心规则', '特别指令', '高频行为', '行为', '角色备注', '备注',
]);
/** 取"首个非空"的卡面字段：场景只有一个、版本/作者这类元数据也不该被拼三遍 */
const FIRST_KEYS = new Set([
    '场景', '版本', '角色版本', '作者', '创作者', '话痨度', '关联世界书', '关联书',
    '深度提示深度', '提示深度', '深度提示角色', '提示角色', '世界',
]);
/** 列表型字段：取并集 */
const LIST_KEYS = new Set(['标签']);

/** 卡面序列化顺序（其余字段按首次出现顺序跟在后面） */
const OUT_CARD_ORDER = [
    '名称', '标签', '描述', '人格', '开场白', '替代开场白', '示例对话',
    '场景', '系统提示', '深度提示', '作者注',
];

/** 条目字段别名归一 */
const ENTRY_ALIAS = {
    关键字: '关键词', 触发词: '关键词', 次要关键字: '次要关键词',
    常驻注入: '常量', 插入位置: '位置', 优先级: '顺序', 分组: '组',
    备注: '注释', 禁用: '启用',
};
/** 条目里要取并集的字段（关键词决定触发时机，两段各写了几个新叫法就都要） */
const ENTRY_UNION_KEYS = new Set(['关键词', '次要关键词']);
/** 条目里要取"或"的布尔字段 */
const ENTRY_OR_KEYS = new Set(['常量', '启用']);

/** 列表拆分（判据与 builder.js 的 splitList 同口径：分号/逗号/顿号/换行） */
function splitList(value) {
    return String(value ?? '')
        .split(/[;；,，、\n]/)
        .map(s => s.trim().replace(/^[-*+•]\s+/, '').trim())
        .filter(Boolean);
}

/** 「是/否」判断（判据与 builder.js 的 toBool 同口径） */
function toBool(value) {
    const v = String(value ?? '').trim().toLowerCase();
    return ['是', '真', 'true', 'yes', '1', '开', '启用'].includes(v);
}

/** 把 parser 的字段字典压成「键 → 逐字原文」（空值丢弃） */
function rawFieldsOf(fields) {
    const out = new Map();
    for (const [key, rec] of Object.entries(fields || {})) {
        const raw = String(rec?.raw ?? '').trim();
        if (!raw) continue;
        out.set(key, raw);
    }
    return out;
}

/**
 * 合并两条同名条目的字段（不同名条目绝不合并 —— 与「世界书补充」同一判据）。
 * 规则：内容按行去重拼接、关键词取并集、常量取「或」，其余字段沿用先出现的那条。
 * @param {Map<string, string>} target 先出现那条的字段
 * @param {Map<string, string>} source 后出现那条的字段
 * @returns {Map<string, string>}
 */
function mergeEntryFields(target, source) {
    const out = new Map(target);
    for (const [key, raw] of source) {
        if (!out.has(key)) { out.set(key, raw); continue; }
        const prev = out.get(key);
        if (key === '内容') {
            out.set(key, mergeLines(prev, raw));
        } else if (ENTRY_UNION_KEYS.has(key)) {
            const seen = new Set();
            const union = [];
            for (const item of [...splitList(prev), ...splitList(raw)]) {
                const k = item.toLowerCase();
                if (seen.has(k)) continue;
                seen.add(k);
                union.push(item);
            }
            out.set(key, union.join('; '));
        } else if (ENTRY_OR_KEYS.has(key)) {
            out.set(key, (toBool(prev) || toBool(raw)) ? '是' : prev);
        }
        // 其余字段（位置/顺序/深度/概率…）保留先出现那条：两段写出不同值时，先出现的是
        // 第一段对该对象的判断，覆盖它只会把用户的预期改掉一半，且没有可比依据
    }
    return out;
}

/** 序列化一个字段：首行接在「键: 」后面，其余行原样（parser 认缩进续行，空行也属于内容） */
function emitField(key, raw) {
    const lines = String(raw ?? '').replace(/\r\n/g, '\n').split('\n');
    const head = lines.shift() ?? '';
    return [`${key}: ${head}`.replace(/\s+$/, ''), ...lines].join('\n');
}

/**
 * 合并 N 段转换结果（各自已 `parse()` 成 AST）成一份插件格式文本。
 *
 * 卡面规则（每一段都只写"它那一段能支撑的部分"，所以不能取最长、也不能取第一段了事）：
 *  · 名称      → 素材显式卡名优先，否则各段**多数票**（票数相同取靠前的段）
 *  · 描述/人格/系统提示/深度提示/示例对话/作者注/核心规则/特别指令 → 按段序拼接 + 整行去重
 *  · 场景/版本/作者/话痨度/关联世界书 → 首个非空（拼三个场景就是三个不相干的地方）
 *  · 标签      → 并集
 *  · 开场白    → 首个非空；其余各段的开场白转成「替代开场白」（编号 节点N，ST 里就是可选开局）
 * 世界书条目：同一条目在多段里各写一份 → 按**归一化后同名**合并（内容按行去重、关键词并集）。
 *
 * @param {{index: number, ast: object}[]} asts 各段的 parse 结果
 * @param {{title?: string}} [opts] title = 素材显式卡名（extractMaterialTitle 的强信号，没有就传空）
 * @returns {{text: string, notes: string[], merges: {title: string, count: number}[], nameSource: string, names: string[], stats: {description: number, entries: number}}}
 */
export function mergeChunkAsts(asts, opts = {}) {
    const parts = (Array.isArray(asts) ? asts : [])
        .filter(x => x && x.ast && typeof x.ast === 'object')
        .slice()
        .sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
    const notes = [];
    const empty = { text: '', notes: ['没有任何分段结果可以合并'], merges: [], nameSource: '', names: [], stats: { description: 0, entries: 0 } };
    if (!parts.length) return empty;

    /* --- 1) 卡面字段：先收集每段的值 --- */
    const slots = new Map();     // 归一化键 → [{raw, index}]
    for (const { index, ast } of parts) {
        for (const [key, rec] of Object.entries(ast.card || {})) {
            const canon = CARD_ALIAS[key] || key;
            const raw = String(rec?.raw ?? '').trim();
            if (!raw) continue;
            const list = slots.get(canon) || [];
            list.push({ raw, index: Number(index) || 0 });
            slots.set(canon, list);
        }
    }

    /* --- 2) 名称：素材标题 > 多数票 > 首段 --- */
    const nameValues = slots.get('名称') || [];
    let name = '';
    let nameSource = '';
    const explicit = String(opts.title ?? '').trim();
    if (explicit) {
        name = explicit;
        nameSource = '素材标题';
    } else if (nameValues.length) {
        const tally = new Map();     // 归一化名 → {count, first, raw}
        for (const v of nameValues) {
            const k = normalizeEntryName(v.raw.split('\n')[0]);
            const hit = tally.get(k) || { count: 0, first: v.index, raw: v.raw };
            hit.count += 1;
            hit.first = Math.min(hit.first, v.index);
            tally.set(k, hit);
        }
        const ranked = [...tally.values()].sort((a, b) => (b.count - a.count) || (a.first - b.first));
        name = ranked[0].raw.split('\n')[0].trim();
        nameSource = ranked.length === 1 ? '各段一致' : '多数票';
        if (ranked.length > 1) {
            const others = ranked.slice(1).map(r => r.raw.split('\n')[0].trim());
            notes.push(`各段写出的「名称」不一致（${[name, ...others].join(' / ')}），已按多数取「${name}」，请核对`);
        }
    }
    const names = nameValues.map(v => v.raw.split('\n')[0].trim());

    /* --- 3) 开场白 + 替代开场白 --- */
    const openings = (slots.get('开场白') || []).slice().sort((a, b) => a.index - b.index);
    const altGroups = (slots.get('替代开场白') || []).slice().sort((a, b) => a.index - b.index);
    const mainOpening = openings.length ? openings[0].raw : '';
    const altItems = [];         // 顺序：出了主开场白那一段自己的替代开场白 → 后面各段多出来的开场白
    const seenAlt = new Set();
    const pushAlt = (raw) => {
        const norm = normalizeEntryName(raw);
        if (!norm || seenAlt.has(norm)) return;
        seenAlt.add(norm);
        altItems.push(raw);
    };
    const mainIndex = mainOpening ? openings[0].index : -1;
    // 按段序走：谁出了主开场白，它自己的「替代开场白」紧跟其后；其余段的开场白降级成替代开场白。
    for (const partIndex of parts.map(p => Number(p.index) || 0)) {
        for (const g of altGroups) {
            if (g.index === partIndex && partIndex === mainIndex) pushAlt(g.raw);
        }
        if (partIndex !== mainIndex) {
            const own = openings.find(o => o.index === partIndex);
            if (own) {
                let body = own.raw;
                // 前面补「节点N：」：buildCard 的 splitNodeSegments 凭这个把整段当成**一个**可选开局，
                // 否则它的缩进续行会被当成额外的替代开场白拆成好几条
                if (!/^\s*\*{0,3}\s*节点[一二三四五六七八九十百\d]+\s*[:：]/.test(body)) {
                    const head = body.split('\n');
                    body = `节点${partIndex}：${head[0]}\n${head.slice(1).join('\n')}`.replace(/\s+$/, '');
                }
                pushAlt(`- ${body}`);
                continue;
            }
            // 这一段没有开场白，只有别的开场节点（罕见）：原样接着放
            for (const g of altGroups) {
                if (g.index === partIndex) pushAlt(g.raw);
            }
        }
    }

    /* --- 4) 其余字段按规则合并 --- */
    const fields = new Map();
    if (name) fields.set('名称', name);
    const order = [...OUT_CARD_ORDER, ...[...slots.keys()].filter(k => !OUT_CARD_ORDER.includes(k))];
    for (const key of order) {
        if (key === '名称' || key === '开场白' || key === '替代开场白') continue;
        const values = (slots.get(key) || []).slice().sort((a, b) => a.index - b.index);
        if (!values.length) continue;
        if (CONCAT_KEYS.has(key)) {
            let merged = '';
            for (const v of values) merged = mergeLines(merged, v.raw);
            if (merged.trim()) fields.set(key, merged);
        } else if (LIST_KEYS.has(key)) {
            const seen = new Set();
            const union = [];
            for (const v of values) {
                for (const item of splitList(v.raw)) {
                    const k = item.toLowerCase();
                    if (seen.has(k)) continue;
                    seen.add(k);
                    union.push(item);
                }
            }
            if (union.length) fields.set(key, union.join('、'));
        } else {
            // FIRST_KEYS + 未知字段：首个非空
            fields.set(key, values[0].raw);
        }
    }
    if (mainOpening) fields.set('开场白', mainOpening);
    if (altItems.length) fields.set('替代开场白', altItems.join('\n'));

    /* --- 5) 世界书条目：跨段同名合并 --- */
    const entries = [];
    const byName = new Map();
    for (const { index, ast } of parts) {
        for (const book of ast.books || []) {
            for (const raw of book.entries || []) {
                const entryName = String(raw?.name ?? '').trim();
                const fieldsOfEntry = rawFieldsOf(raw?.fields);
                if (!fieldsOfEntry.size) continue;
                const norm = normalizeEntryName(entryName);
                if (!norm) { entries.push({ name: entryName, fields: fieldsOfEntry, count: 1 }); continue; }
                const hit = byName.get(norm);
                if (!hit) {
                    const rec = { name: entryName, fields: fieldsOfEntry, count: 1 };
                    byName.set(norm, rec);
                    entries.push(rec);
                    continue;
                }
                hit.fields = mergeEntryFields(hit.fields, fieldsOfEntry);
                hit.count += 1;
            }
        }
    }
    const merges = entries.filter(e => e.count > 1).map(e => ({ title: e.name, count: e.count }));
    if (merges.length) {
        const shown = merges.slice(0, 3).map(m => `「${m.title}」出现 ${m.count} 次`).join('、');
        notes.push(`${shown}${merges.length > 3 ? ` 等 ${merges.length} 组` : ''}，是同一对象，已合并成一条（内容按行去重、关键词取并集）`);
    }

    /* --- 6) 序列化成插件格式（下游只认这一份文本） --- */
    const out = [];
    if (fields.size) {
        out.push('【角色卡】');
        for (const [key, raw] of fields) out.push(emitField(key, raw));
    }
    if (entries.length) {
        out.push('【世界书】');
        for (const e of entries) {
            out.push(`### 条目：${e.name || '未命名条目'}`);
            // 元数据在前、内容在最后：parser 里「内容:」之后整段都归内容，元数据写到后面就没救了
            const metas = [...e.fields.keys()].filter(k => k !== '内容');
            for (const key of metas) out.push(emitField(key, e.fields.get(key)));
            if (e.fields.has('内容')) out.push(emitField('内容', e.fields.get('内容')));
            out.push('');
        }
    }
    const text = out.join('\n').trim();

    /* --- 7) 体检类提示（只提示，不进 collectErrors —— 红线 17） --- */
    const description = String(fields.get('描述') ?? '');
    if (description.length > 1200) {
        notes.push(`合并后「描述」${description.length} 字（${parts.length} 段拼起来的）：卡面偏大，建议勾上「精简卡面」，或把细节挪进世界书条目、卡面只留核心`);
    }
    const noCard = !fields.size;
    if (noCard) notes.push('各段都只产出了世界书条目（没有卡面字段）：只能当世界书用，建卡会缺「名称」');
    const cardParts = parts.filter(p => Object.keys(p.ast.card || {}).length).length;
    if (!noCard && cardParts < parts.length) {
        notes.push(`${parts.length} 段里有 ${parts.length - cardParts} 段只出了条目、没有卡面字段（这些段的卡面内容靠别的段补）`);
    }
    return { text, notes, merges, nameSource, names, stats: { description: description.length, entries: entries.length } };
}
