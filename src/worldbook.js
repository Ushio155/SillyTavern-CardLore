/**
 * worldbook.js —— 「世界书补充」模式的纯函数层
 *
 * 职责（全部确定性、可离线测）：
 *  1) 目录摘要：把已有世界书压成「注释 + 关键词 + 内容首 N 字」，供模型去重参考
 *  2) 命中展开：素材里出现某条目关键词时，把该条升级为**全文**（否则模型没法写"完整更新"）
 *  3) 去重分类：新条目 → 新增 / 更新 / 冲突（本地名字与关键词匹配，不交给模型判断）
 *  4) 常驻成本告警：大卡世界书常驻条目每轮都进上下文，只提醒、不阻断
 *  5) 输出体检：没有关键词、内容过长、内容在素材里找不到对应文字（疑似编造）
 *  6) 「仅创建世界书」的新书名校验与重名判定（新书要落盘，名字必须能原样成为文件名）
 *  7) 批次内同名条目的自动合并：同一个对象被分段抽了两遍时并成一条（**只认同名，不认同关键词**）
 *
 * 为什么去重判定必须本地做：让模型回答"这条是不是已经有了"，它会漏看目录、
 * 会照抄目录、会为目录里的条目编造素材里没有的信息。分工是——
 * **AI 只负责"看过目录后别重复写"，判定"是不是同一条"由本地匹配说了算。**
 *
 * ⚠ 本模块**必须零 import**：离线测试用 `data:` URL 加载（见 .cardlore-test/*.mjs），
 *    data: URL 无法解析相对说明符，任何 import 都会让整套测试加载失败。
 */

/** 目录摘要里每条给多少字（注释 + 关键词之外的内容预览长度） */
export const DIGEST_MAX_CHARS_PER_ENTRY = 80;
/** 目录最多列多少条（超出截断，并在提示词里显式声明"目录不完整"） */
export const DIGEST_MAX_ENTRIES = 200;
/** 素材关键词命中的条目升级为全文：条数与总字数双上限 */
export const EXPAND_MAX_ENTRIES = 5;
export const EXPAND_MAX_CHARS = 2000;
/** 常驻成本告警阈值：条数或字数任一超限即提示（按 25% 上下文预算估：16k 上下文 ≈ 4k token ≈ 6k 汉字） */
export const CONSTANT_WARN_COUNT = 10;
export const CONSTANT_WARN_CHARS = 3000;
/** 单条内容过长告警（太长的条目会挤占上下文，且多半该拆成两条） */
export const ENTRY_MAX_CHARS = 600;
/** 反幻觉：条目内容里"能在素材里找到"的长片段占比低于此值 → 疑似编造 */
export const MIN_ENTRY_EVIDENCE = 0.3;

/* ---------------- 基础工具 ---------------- */

/** ST 的 entries 可能是字典（uid 字符串键）也可能是数组；统一成数组 */
export function entriesOf(entries) {
    if (!entries) return [];
    if (Array.isArray(entries)) return entries.filter(e => e && typeof e === 'object');
    return Object.values(entries).filter(e => e && typeof e === 'object');
}

/** 条目关键词（key + keysecondary，去重保序） */
export function entryKeywords(entry) {
    const out = [];
    for (const field of [entry?.key, entry?.keysecondary]) {
        if (Array.isArray(field)) out.push(...field);
        else if (typeof field === 'string' && field) out.push(field);
    }
    return [...new Set(out.map(s => String(s ?? '').trim()).filter(Boolean))];
}

/** 条目显示名：注释 → 首个关键词 → uid */
export function entryTitle(entry) {
    const comment = String(entry?.comment ?? '').trim();
    if (comment) return comment;
    const first = entryKeywords(entry)[0];
    if (first) return first;
    return `条目 ${entry?.uid ?? '?'}`;
}

/** 按 Unicode 码点计长度（`String.length` 会把 emoji/生僻字算成 2，截断会切出半个代理对） */
export function charLength(s) {
    return Array.from(String(s ?? '')).length;
}

/** 按码点安全截断，超长时补省略号 */
export function truncateChars(s, max) {
    const chars = Array.from(String(s ?? ''));
    if (chars.length <= max) return chars.join('');
    return chars.slice(0, max).join('') + '…';
}

/** 压成一行（摘要用；保留内容里的 `·` 子要点，只折叠空白） */
export function oneLine(s) {
    return String(s ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 名字/关键词归一化：去空白、书名号、各种括号引号、标点与分隔符，转小写。
 * 必须比 fidelity.js 的 normalizeForCompare **更宽**：那个只去分隔符，
 * 会把「(青岚宗)」「《青岚宗》」「QingLan」「qinglan」判成四个不同对象。
 */
const NAME_STRIP_RE = /[\s《》〈〉【】\[\]（）()「」『』"'“”‘’·・•,，.。:：;；!！?？\-—–_/\\|｜~～`+*]/g;
export function normalizeEntryName(s) {
    return String(s ?? '').replace(NAME_STRIP_RE, '').toLowerCase();
}

/** 文本归一化（反幻觉比对用）：只去空白与标点，保留大小写与大写差异 */
const EVIDENCE_STRIP_RE = /[\s、，；;|｜,*`·・•—–\-_/\\~～]/g;
export function normalizeForEvidence(s) {
    return String(s ?? '').replace(EVIDENCE_STRIP_RE, '');
}

/* ---------------- 1) 目录摘要 ---------------- */

/**
 * 把世界书压成目录行：`- 标题 ｜ 关键词：a / b ｜ 内容前 N 字`
 * 排序：常驻优先 → order 小的优先 → uid 小的优先（截断时先丢最不重要的）。
 * @param {object|array} entries ST world info entries
 * @param {{maxCharsPerEntry?: number, maxEntries?: number}} [opts]
 * @returns {{items: {uid: any, title: string, line: string}[], lines: string[], total: number,
 *            shown: number, hidden: number, chars: number, truncated: boolean,
 *            constantCount: number, constantChars: number}}
 */
export function worldbookDigest(entries, opts = {}) {
    const maxCharsPerEntry = opts.maxCharsPerEntry ?? DIGEST_MAX_CHARS_PER_ENTRY;
    const maxEntries = opts.maxEntries ?? DIGEST_MAX_ENTRIES;
    const all = entriesOf(entries);

    const sorted = [...all].sort((a, b) => {
        const ca = a?.constant ? 0 : 1;
        const cb = b?.constant ? 0 : 1;
        if (ca !== cb) return ca - cb;
        const oa = Number(a?.order ?? 100);
        const ob = Number(b?.order ?? 100);
        if (Number.isFinite(oa) && Number.isFinite(ob) && oa !== ob) return oa - ob;
        return Number(a?.uid ?? 0) - Number(b?.uid ?? 0);
    });
    const shownList = sorted.slice(0, maxEntries);
    const items = shownList.map(e => {
        const title = entryTitle(e);
        const keys = entryKeywords(e);
        const body = truncateChars(oneLine(e?.content), maxCharsPerEntry) || '(空)';
        const line = `- ${title} ｜ 关键词：${keys.length ? keys.join(' / ') : '(无关键词)'}${e?.constant ? ' ｜ 常驻' : ''} ｜ ${body}`;
        return { uid: e?.uid, title, line };
    });
    const stats = constantStats(all);
    return {
        items,
        lines: items.map(i => i.line),
        total: all.length,
        shown: items.length,
        hidden: Math.max(0, all.length - items.length),
        chars: items.map(i => i.line).join('\n').length,
        truncated: all.length > items.length,
        ...stats,
    };
}

/** 常驻条目统计（每轮都进 prompt 的那部分成本） */
export function constantStats(entries) {
    let count = 0;
    let chars = 0;
    for (const e of entriesOf(entries)) {
        if (!e?.constant) continue;
        count += 1;
        chars += String(e?.content ?? '').length;
    }
    return { constantCount: count, constantChars: chars };
}

/* ---------------- 2) 命中展开 ---------------- */

/**
 * 找出「素材里提到了它的关键词」的条目：这些条目要升级成全文给模型。
 * 为什么必须有：目录只有 80 字，模型据此写"更新"只会把内容写残；
 * 但也不能全给全文（200 条 = 8 万字，直接撞输入硬上限）。
 * @returns {{uids: any[], titles: string[], chars: number}}
 */
export function expansionTargets(entries, material, opts = {}) {
    const maxCount = opts.maxEntries ?? EXPAND_MAX_ENTRIES;
    const maxChars = opts.maxChars ?? EXPAND_MAX_CHARS;
    const hay = normalizeForEvidence(material);
    if (!hay) return { uids: [], titles: [], chars: 0 };

    const hits = [];
    for (const e of entriesOf(entries)) {
        const keys = entryKeywords(e).map(normalizeForEvidence).filter(k => k.length >= 2);
        if (!keys.some(k => hay.includes(k))) continue;
        hits.push({ uid: e?.uid, title: entryTitle(e), len: String(e?.content ?? '').length });
    }
    // 同样上限下尽量多展开：短的先给
    hits.sort((a, b) => a.len - b.len);

    const picked = [];
    let chars = 0;
    for (const h of hits) {
        if (picked.length >= maxCount) break;
        // 已选中条目占的额度之外还放得下这一条就收；放不下就跳过它继续看更短的
        if (picked.length && chars + h.len > maxChars) continue;
        picked.push(h);
        chars += h.len;
    }
    return { uids: picked.map(h => h.uid), titles: picked.map(h => h.title), chars };
}

/* ---------------- 3) 目录参考块（真正拼进 prompt 的文本） ---------------- */

/**
 * 构造「已有条目目录」参考块。
 * 开关关掉时返回空块 —— 这是用户明确要求的「不开启则直接对输入内容适配扩展」。
 * @param {object|array} entries 目标世界书 entries
 * @param {{material?: string, dedupe?: boolean}} [opts]
 * @returns {{text: string, chars: number, total: number, shown: number, expanded: number,
 *            truncated: boolean, expandedTitles: string[], constantCount: number, constantChars: number}}
 */
export function buildReferenceBlock(entries, opts = {}) {
    const material = opts.material ?? '';
    const dedupe = opts.dedupe !== false;
    const all = entriesOf(entries);
    const stats = constantStats(all);

    if (!dedupe || !all.length) {
        return {
            text: '', chars: 0, total: all.length, shown: 0, expanded: 0,
            truncated: false, expandedTitles: [], ...stats,
        };
    }

    const digest = worldbookDigest(all);
    const exp = expansionTargets(all, material);
    const expandedSet = new Set(exp.uids.map(String));
    const byUid = new Map(all.map(e => [String(e?.uid), e]));

    const digestLines = digest.items.filter(it => !expandedSet.has(String(it.uid))).map(it => it.line);
    const expandedLines = exp.uids.map(uid => {
        const e = byUid.get(String(uid));
        const keys = entryKeywords(e).join(' / ') || '(无关键词)';
        const content = String(e?.content ?? '').trim() || '(空)';
        return `- 【完整】${entryTitle(e)} ｜ 关键词：${keys}\n  内容：${content}`;
    });

    const header = `【已有条目目录 · 机器生成】目标世界书已有 ${digest.total} 条条目`
        + (digest.hidden
            ? `，下面只列出 ${digest.shown} 条（**目录不完整**，另有 ${digest.hidden} 条未列出）。`
            : '，全部列出。');
    const rules = '这个目录只有两个用途：① 已经写过、且本次素材没有新信息的内容**不要重复输出**；'
        + '② 同一个对象需要补充时，写「操作：更新」并在「内容」里给出**完整**内容（不是差异）。'
        + '禁止照抄本目录；禁止为目录里的条目补充素材中不存在的信息。';
    const expandNote = exp.uids.length
        ? `其中 ${exp.uids.length} 条与本次素材的关键词重合，已给出完整内容，可直接补写或更新：`
        : '';

    const text = [
        header,
        rules,
        digestLines.length ? digestLines.join('\n') : '',
        expandNote,
        expandedLines.join('\n'),
    ].filter(Boolean).join('\n');

    return {
        text,
        chars: text.length,
        total: digest.total,
        shown: digest.shown,
        expanded: exp.uids.length,
        expandedTitles: exp.titles,
        truncated: digest.truncated,
        ...stats,
    };
}

/* ---------------- 4) 常驻成本告警（只警告，不阻断） ---------------- */

/**
 * 常驻条目过多时给一句提示。永远是提示：部分用户不在乎 token 消耗，
 * 因此这里**不得**返回错误、不得参与 onApply / onAiConvert 的拦截判断。
 * @param {object|array} entries 条目（已有书）/ 条目数组（新建书用 `items.map(i => i.entry)`）
 * @param {{maxCount?: number, maxChars?: number, forNewBook?: boolean}} [opts]
 *        `forNewBook` 只改措辞（「新建的书将有」）：新建时这本书还不存在，说"目标世界书有"是错的
 * @returns {string|null} 文案；未超阈值返回 null
 */
export function constantCostWarning(entries, opts = {}) {
    const maxCount = opts.maxCount ?? CONSTANT_WARN_COUNT;
    const maxChars = opts.maxChars ?? CONSTANT_WARN_CHARS;
    const { constantCount, constantChars } = constantStats(entries);
    if (!constantCount) return null;
    if (constantCount < maxCount && constantChars < maxChars) return null;
    const subject = opts.forNewBook ? '新建的书将有' : '目标世界书有';
    return `⚠ ${subject} ${constantCount} 条常驻条目（合计约 ${constantChars} 字），每轮对话都会进上下文。`
        + 'ST 世界书预算默认只占上下文的 25%，超出会按 order 静默丢弃条目（可在世界书设置里打开溢出告警）。'
        + '不在乎这些 token 消耗的话可以忽略这条提示。';
}

/* ---------------- 5) 与已有条目去重分类 ---------------- */

/**
 * 把「本次要写入的条目」逐条分类。
 *
 * - `update`：本地确定性地判定为同一对象（注释归一化后相同，或关键词有交集）
 * - `conflict`：本批次内自己撞了（两条新条目同名/同关键词）—— 模型一次吐两条同义条目很常见
 * - `new`：其余
 *
 * AI 的 `操作：更新` 只是提示：若本地找不到匹配目标，就降级成 `new`（见 index.js），
 * 反向不成立 —— AI 说「新增」但本地判出同名，就是 `update`，由用户在预览里改。
 *
 * @param {object[]} newEntries buildBook 产出的条目数组/dict
 * @param {object|array} existing 目标世界书现有 entries
 * @returns {{action: 'new'|'update'|'conflict', why: 'comment'|'key'|'batch'|'', matchedUid: any, matchedTitle: string}[]}
 */
export function classifyAgainstExisting(newEntries, existing) {
    const existingList = entriesOf(existing);
    const nameToUid = new Map();
    const keyToUid = new Map();
    const uidToTitle = new Map();
    for (const e of existingList) {
        uidToTitle.set(String(e?.uid), entryTitle(e));
        const name = normalizeEntryName(entryTitle(e));
        if (name && !nameToUid.has(name)) nameToUid.set(name, e?.uid);
        for (const k of entryKeywords(e)) {
            const nk = normalizeEntryName(k);
            if (nk && !keyToUid.has(nk)) keyToUid.set(nk, e?.uid);
        }
    }

    const seenName = new Set();
    const seenKey = new Map();

    return entriesOf(newEntries).map(entry => {
        const name = normalizeEntryName(entryTitle(entry));
        const keys = entryKeywords(entry).map(normalizeEntryName).filter(Boolean);

        let result = { action: 'new', why: '', matchedUid: null, matchedTitle: '' };
        if (name && nameToUid.has(name)) {
            const uid = nameToUid.get(name);
            result = { action: 'update', why: 'comment', matchedUid: uid, matchedTitle: uidToTitle.get(String(uid)) ?? entryTitle(entry) };
        } else {
            const keyHit = keys.find(k => keyToUid.has(k));
            if (keyHit) {
                const uid = keyToUid.get(keyHit);
                result = { action: 'update', why: 'key', matchedUid: uid, matchedTitle: uidToTitle.get(String(uid)) ?? entryTitle(entry) };
            } else if (name && seenName.has(name)) {
                result = { action: 'conflict', why: 'batch', matchedUid: null, matchedTitle: entryTitle(entry) };
            } else {
                const dupKey = keys.find(k => seenKey.has(k));
                if (dupKey) result = { action: 'conflict', why: 'batch', matchedUid: null, matchedTitle: seenKey.get(dupKey) };
            }
        }

        if (name) seenName.add(name);
        for (const k of keys) if (!seenKey.has(k)) seenKey.set(k, entryTitle(entry));
        return result;
    });
}

/* ---------------- 6) 抽取输出的元数据处理 ---------------- */

const ENTRY_TITLE_RE = /^\s*#{0,4}\s*条目\s*[:：]\s*(.+?)\s*$/;
const OP_RE = /^\s*操作\s*[:：]\s*(新增|更新|跳过)/;

/**
 * 抽掉模型输出的 `操作：新增/更新/跳过` 行。
 *
 * 为什么要抽：这个行是给人看的意图标记，不是 ST 世界书字段。
 * 留着的话 parser 会把它当未知字段塞进条目 fields，builder 再报一条
 * 「未知字段「操作」（将被忽略）」——纯噪音。抽出来的意图单独返回。
 *
 * @returns {{text: string, ops: Record<string, 'new'|'update'|'skip'>}}
 */
export function stripExtractMeta(text) {
    const kept = [];
    const ops = {};
    let current = '';
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const title = line.match(ENTRY_TITLE_RE);
        if (title) {
            current = title[1].trim();
            kept.push(line);
            continue;
        }
        const op = line.match(OP_RE);
        if (op) {
            if (current) ops[current] = op[1] === '更新' ? 'update' : op[1] === '跳过' ? 'skip' : 'new';
            continue;
        }
        kept.push(line);
    }
    return { text: kept.join('\n'), ops };
}

/* ---------------- 7) 输出体检 ---------------- */

/**
 * 条目内容里有多少字能在素材里找到（反幻觉）。
 * 只比对 ≥4 字的片段：短词（「是的」「但是」）到处都有，算进来没有意义。
 * @returns {number} 0..1；内容太短无法验证时返回 1（不误判）
 */
export function entryEvidence(entry, material) {
    const hay = normalizeForEvidence(material);
    if (!hay) return 0;
    const segments = String(entry?.content ?? '')
        .split(/[\s、，；;|｜,。.！!？?：:…—–\-_/\\~～"“”'‘’（）()「」『』\[\]【】《》]+/)
        .map(normalizeForEvidence)
        .filter(s => s.length >= 4);
    if (!segments.length) return 1;
    return segments.filter(s => hay.includes(s)).length / segments.length;
}

/**
 * 抽取结果体检：不阻断，只给逐条提示（高严重度的条目在预览里默认不勾选）。
 *
 * ⚠️ `book?.entries ?? book` 这个写法对**数组**是错的：数组自带 `entries` 方法，
 * 于是 `book?.entries` 拿到的是函数、`Object.values(fn)` 是 `[]` —— 症状是"传数组进来
 * 一条提示都没有"，而且完全不报错（v1.3.2 合并后改成传数组时踩到，靠 J9 抓到）。
 * @param {{entries?: object}|object[]} book 世界书（`{entries}`）或**条目数组**
 * @returns {{uid: any, title: string, severity: 'high'|'low', message: string}[]}
 */
export function extractionWarnings(book, material) {
    const out = [];
    const entries = entriesOf(Array.isArray(book) ? book : (book?.entries ?? book));
    for (const e of entries) {
        const title = entryTitle(e);
        if (!entryKeywords(e).length) {
            out.push({ uid: e?.uid, title, severity: 'low', message: `条目「${title}」没有关键词，永远不会被触发（关键词是条目的开关）` });
        }
        const len = charLength(String(e?.content ?? '').trim());
        if (len > ENTRY_MAX_CHARS) {
            out.push({ uid: e?.uid, title, severity: 'low', message: `条目「${title}」内容 ${len} 字偏长（建议 ≤${ENTRY_MAX_CHARS} 字，必要的话拆成两条）` });
        }
        const ratio = entryEvidence(e, material);
        if (ratio < MIN_ENTRY_EVIDENCE) {
            out.push({
                uid: e?.uid, title, severity: 'high',
                message: `条目「${title}」的内容在素材里找不到对应文字（重合 ${Math.round(ratio * 100)}%），可能是模型自己编的，请逐条核对`,
            });
        }
    }
    return out;
}

/**
 * 世界书指纹：条目数 + 每条（uid / 注释 / 内容长度）排序后拼串的 FNV-1a 哈希。
 *
 * 为什么需要：saveWorldInfo 是**整本覆盖写**。用户在预览之后回 ST 面板手改了两条，
 * 我们再写一次就把手改冲掉了，而且没有任何报错。写入前比一次指纹，不一致就让用户重来，
 * 比事后"我的改动怎么没了"便宜得多。
 */
export function fingerprintWorldbook(entries) {
    const list = entriesOf(entries);
    const s = list
        .map(e => `${e?.uid}|${String(e?.comment ?? '')}|${charLength(e?.content)}`)
        .sort()
        .join('~');
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return `${(h >>> 0).toString(16)}:${list.length}`;
}

/* ---------------- 8) 写入合并规则 ---------------- */
/**
 * 「更新」语义：**只替换内容 + 并集关键词**，其余字段一律保留用户现有设置。
 * 不能整条覆盖 —— 用户可能在 ST 里给这条调过 order / 常驻 / 概率 / 分组，
 * 一次"补充"把它们冲掉，比重复条目更难发现。
 * @param {object} target 目标世界书里的现有条目（原地修改）
 * @param {object} source 本次生成的条目
 */
export function mergeEntryUpdate(target, source) {
    target.content = String(source?.content ?? target?.content ?? '');
    target.key = unionKeys(target.key, source?.key);
    if (Array.isArray(source?.keysecondary) && source.keysecondary.length) {
        target.keysecondary = unionKeys(target.keysecondary, source.keysecondary);
    }
    return target;
}

/** 关键词并集（去重保序）。两处合并规则共用：写入已有书（上面）与批次内合并（第 10 节） */
function unionKeys(a, b) {
    const clean = v => (Array.isArray(v) ? v.map(s => String(s ?? '').trim()).filter(Boolean) : []);
    return [...new Set([...clean(a), ...clean(b)])];
}

/* ---------------- 9) 「仅创建世界书」：新书名校验与重名判定 ---------------- */

/**
 * 这些字符会被服务端 `sanitize-filename` **悄悄删掉**（`/api/worldinfo/edit` 里
 * `sanitize(name + '.json')`），于是落盘文件名和我们传进去的名字对不上：
 * 建完之后 `world_names` 里没有"我们以为的名字"，自动选中、后续补写全部静默落空。
 * 与其事后猜，不如写入前就拒 —— 反正这些字符当书名也没人会想要。
 */
const BOOK_NAME_BAD_RE = /[<>:"/\\|?*\u0000-\u001f]/;
const BOOK_NAME_MAX = 64;

/**
 * 校验新建世界书的名字。
 * @param {string} raw 用户输入
 * @returns {{ok: boolean, name: string, error: string}}
 */
export function validateBookName(raw) {
    const name = String(raw ?? '').trim();
    if (!name) {
        return { ok: false, name: '', error: '请先给新建的世界书起个名字（例如「青岚宗设定集」）。' };
    }
    if (BOOK_NAME_BAD_RE.test(name)) {
        return { ok: false, name, error: '世界书名里不能有 \\ / : * ? " < > | 这些字符：ST 会把它们悄悄删掉，导致书名和文件对不上。' };
    }
    // sanitize-filename 还会去掉结尾的点和空格（trim 已经处理了空格），去掉后就改名了
    if (name.endsWith('.')) {
        return { ok: false, name, error: '世界书名不能以「.」结尾：ST 会把结尾的点去掉，导致书名和文件对不上。' };
    }
    const len = charLength(name);
    if (len > BOOK_NAME_MAX) {
        return { ok: false, name, error: `世界书名太长（${len} 字，最多 ${BOOK_NAME_MAX} 字）。` };
    }
    return { ok: true, name, error: '' };
}

/**
 * 世界书名是否同一个：ST 自己判重名用 `equalsIgnoreCaseAndAccents`，而且
 * Windows 文件系统本身不区分大小写 —— 所以「QingLan」「qinglan」在建书这事上是同一本。
 */
export function sameBookName(a, b) {
    const na = String(a ?? '').trim().toLowerCase();
    const nb = String(b ?? '').trim().toLowerCase();
    return Boolean(na) && na === nb;
}

/**
 * 在现有书名列表里找同名的（用来拒绝覆盖）。
 * @param {string[]} names `world_names`
 * @param {string} raw 想用的名字
 * @returns {string} 命中的那个现有名字（用它的写法回报给用户）；没有则空串
 */
export function findExistingBookName(names, raw) {
    const list = Array.isArray(names) ? names : [];
    const name = String(raw ?? '').trim();
    if (!name) return '';
    return list.find(n => sameBookName(n, name)) ?? '';
}

/* ---------------- 10) 批次内同名条目的自动合并 ---------------- */

/**
 * 按行去重拼接两段内容：A 的行先全部保留，B 里 A 没有的行追加在后面。
 *
 * 只去重**整行同一**（折叠空白后）的行。语义相近但措辞不同的两行不合并 ——
 * 那是同一对象的两种描述，删掉哪一句都是丢信息，而合并的目的恰恰是"不丢"。
 * 顺序也刻意保留"先出现的在前"：用户读预览看到的就是原文的叙述次序。
 * @param {string} a 先前那一段的内容
 * @param {string} b 后出现那一段的内容
 * @returns {string} 合并后的内容
 */
export function mergeEntryContent(a, b) {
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

/**
 * 把同一批次里**名字归一化后相同**的条目合并成一条（跨段同一对象的自动合并）。
 *
 * 为什么只认同名、不认同关键词：世界书的关键词回答的是"什么时候该被触发"，
 * 天然会重叠（两个角色都有「师父」、两把武器都有「剑」）。按关键词合并会把两个
 * **不同对象**揉成一条，而这种错误用户几乎看不出来。关键词撞车仍旧留给人判
 * （`classifyAgainstExisting` 的 `conflict` + 用户选新增/跳过）。
 *
 * 合并后保留**首次出现**那条的位置与 order/position 等字段，只改三样：
 * 内容（按行去重拼接）、关键词（并集）、常驻（任一段标了常驻就算常驻 —— 两段里有一段
 * 认定它是全局铁律，合起来仍然是）。条目数会变少，所以调用方必须把 `merges` 讲给用户
 * 听（预览里的「合并 N」+ 一条提示），不能静默少掉一行。
 *
 * @param {object[]|object} entries buildBook 产出的条目（数组或 uid 键字典）
 * @returns {{entries: object[], merges: {title: string, count: number, titles: string[], chars: number}[]}}
 */
export function mergeBatchEntries(entries) {
    const list = entriesOf(entries);
    const keep = [];
    const byName = new Map();
    for (const entry of list) {
        const name = normalizeEntryName(entryTitle(entry));
        // 名字为空（注释和关键词都没有）：没有可靠的身份，一律不合并
        if (!name) { keep.push(entry); continue; }
        const hit = byName.get(name);
        if (!hit) {
            byName.set(name, { entry, titles: [entryTitle(entry)], count: 1 });
            keep.push(entry);
            continue;
        }
        const target = hit.entry;
        target.content = mergeEntryContent(target.content, entry.content);
        target.key = unionKeys(target.key, entry.key);
        if (Array.isArray(entry.keysecondary) && entry.keysecondary.length) {
            target.keysecondary = unionKeys(target.keysecondary, entry.keysecondary);
        }
        if (entry.constant) target.constant = true;
        hit.count += 1;
        hit.titles.push(entryTitle(entry));
    }
    const merges = [];
    for (const hit of byName.values()) {
        if (hit.count < 2) continue;
        merges.push({ title: hit.titles[0], count: hit.count, titles: [...hit.titles], chars: charLength(hit.entry.content) });
    }
    return { entries: keep, merges };
}

/**
 * 合并结果的说明文案（给状态栏/预览用）。没有任何合并时返回空串。
 * 点名的组数有上限：20 组合并逐条念出来就是噪音，用户要看的是"有没有被吃掉内容"。
 * @param {object[]} merges `mergeBatchEntries().merges`
 * @param {{limit?: number}} [opts] 最多点名几组（默认 3）
 * @returns {string}
 */
export function describeBatchMerges(merges, opts = {}) {
    const list = Array.isArray(merges) ? merges.filter(m => m && m.count >= 2) : [];
    if (!list.length) return '';
    const limit = opts.limit ?? 3;
    const parts = list.slice(0, limit).map(m => `「${m.title}」出现 ${m.count} 次`);
    const more = list.length > limit ? ` 等 ${list.length} 组` : '';
    return `本批次里 ${parts.join('、')}${more}，是同一个对象，已自动合并成 ${list.length} 条`
        + '（内容按行去重拼接、关键词取并集）；不想合并可以关掉「跨段同名条目合并」，再点一次「生成条目」。';
}
