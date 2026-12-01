/**
 * residue.js —— 「上一次创建的东西还在」检测。
 *
 * 起因（用户实测反馈）：改完内容再点「应用」，角色列表里多出 `林晚1.png`、世界书列表里多出
 * 「林晚的世界书 (2)」…… 用户是**事后**才发现攒了一堆，而且不知道哪份是哪份。
 * 根因是宿主的命名策略"只增不减"（角色卡走 `getUniqueName`，永不覆盖同名文件；世界书走
 * `getFreeWorldName()`，永远带 ` (N)`）。插件**不能**、也不该替用户删东西 —— 删卡删书都是
 * 不可逆操作，必须由用户决定。
 *
 * 能做的是把"上一版还在"这件事说在**动手之前**：
 *   ① 每成功创建一次，记下自己建了什么（`settings.lastCreated`）；
 *   ② 下次打开弹窗 / 动手之前，拿当前的角色列表与世界书列表核对它们是否还在；
 *   ③ 还在就在弹窗里显式列出来（书名带 ` (N)` 一起给，方便去列表里认领）。
 * **只提示，不拦截**：删不删是用户的事，这里的任何东西都不进 `collectErrors`。
 *
 * 判定口径（为什么不是"记住 uid"）：宿主不给插件任何稳定的 id —— 角色卡的文件名会被改写
 * （`林晚.png` → `林晚1.png`），世界书的书名也会被补 ` (N)`。所以只能按"上一次拿到的最终
 * 名字/文件名"做**精确**匹配：名字都不一样的，一定不是我们建的那一份；名字一样的才提示。
 *
 * 纯函数、零依赖（浏览器与 Node 都能跑，离线断言见 .cardlore-test/state-guard.mjs）。
 */

/** 去掉首尾空白并把非字符串压成空串（设置里可能是 null / undefined / 数字） */
function cleanText(v) {
    return typeof v === 'string' ? v.trim() : '';
}

/**
 * 记下"这一次建了什么"。角色卡与世界书都可能缺省（只建书、或建卡时没写书）。
 * @param {{charName?: string, avatar?: string, bookName?: string, at?: number}} [info]
 * @returns {{charName: string, avatar: string, bookName: string, at: number}|null} 两样都没有 → null
 */
export function makeLastCreated({ charName, avatar, bookName, at } = {}) {
    const char = cleanText(charName);
    const book = cleanText(bookName);
    if (!char && !book) return null;
    const stamp = Number(at);
    return {
        charName: char,
        avatar: cleanText(avatar),
        bookName: book,
        at: Number.isFinite(stamp) && stamp > 0 ? stamp : Date.now(),
    };
}

/**
 * 防御性解析设置里的 `lastCreated`：手改过设置、或旧版本写坏的形状都当没有。
 * @param {unknown} raw
 */
export function normalizeLastCreated(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const char = cleanText(raw.charName);
    const book = cleanText(raw.bookName);
    if (!char && !book) return null;
    return { charName: char, avatar: cleanText(raw.avatar), bookName: book, at: Number(raw.at) || 0 };
}

function pushUnique(list, value) {
    if (value && !list.includes(value)) list.push(value);
}

/**
 * 对照当前列表，找出上一次创建、且**仍然存在**的东西。
 * @param {unknown} lastCreated settings.lastCreated
 * @param {{characters?: Array<{name?: string, avatar?: string}>, worldNames?: string[]}} [lists]
 * @returns {{characters: string[], books: string[]}} 展示用的名字（角色取 name，书取书名原样）
 */
export function findResidue(lastCreated, { characters = [], worldNames = [] } = {}) {
    const last = normalizeLastCreated(lastCreated);
    const out = { characters: [], books: [] };
    if (!last) return out;

    // 角色卡：文件名精确命中（我们自己建的那份）或名字精确命中（同名副本）。
    // 两条都判，是因为宿主改写的是**文件名**，`name` 字段通常还留在原值上。
    const chars = Array.isArray(characters) ? characters : [];
    for (const c of chars) {
        if (!c || typeof c !== 'object') continue;
        const name = cleanText(c.name);
        const avatar = cleanText(c.avatar);
        const hitAvatar = Boolean(last.avatar) && avatar === last.avatar;
        const hitName = Boolean(last.charName) && name === last.charName;
        if (hitAvatar || hitName) pushUnique(out.characters, name || avatar);
    }

    // 世界书：书名精确命中（` (N)` 是名字的一部分，必须原样比）
    if (last.bookName) {
        const books = Array.isArray(worldNames) ? worldNames : [];
        for (const b of books) {
            if (cleanText(b) === last.bookName) pushUnique(out.books, last.bookName);
        }
    }
    return out;
}

/** 是否还有残留（空对象也算没有） */
export function hasResidue(residue) {
    return Boolean(residue) && ((residue.characters?.length || 0) + (residue.books?.length || 0) > 0);
}

/**
 * 「角色卡「林晚」、世界书「林晚的世界书 (1)」」这种列表；没有残留时是空串。
 * @param {{characters?: string[], books?: string[]}} residue
 */
export function describeResidue(residue) {
    const parts = [];
    for (const n of (residue?.characters || [])) parts.push(`角色卡「${n}」`);
    for (const n of (residue?.books || [])) parts.push(`世界书「${n}」`);
    return parts.join('、');
}

/**
 * 弹窗里那一行提示。没有残留返回空串（调用方据此隐藏整块，不要用无意义的提示占位）。
 * @param {{characters?: string[], books?: string[]}} residue
 * @param {string} [createHint] "再点会怎样"这句随操作不同（应用 / 新建并写入）
 */
export function residueNote(residue, createHint = '再点「应用」会再建一份') {
    const who = describeResidue(residue);
    if (!who) return '';
    return `上一版还在：${who}。${createHint}（宿主不会覆盖同名卡/书，旧的那份不会自动消失）—— 要改内容请先在角色列表 / 世界书列表里删掉它。`;
}
