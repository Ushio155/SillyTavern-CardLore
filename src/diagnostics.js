/**
 * diagnostics.js —— 解析诊断的聚合与折叠（预览只渲染前 N 组）。
 *
 * 起因（用户实测反馈）：「复制整本小说过去，前端直接卡死」。
 * 解析链路本身很快（实测 50 万字：parse 7 ms、buildCard 0.1 ms、落位自检 27 ms），
 * 真正吃掉浏览器的是**预览 DOM**：小说里每一行无法归属的散文都会产生一条
 * 「角色卡区块内无法归属的文本：「…」」（parser.js），50 万字约 2.4 万条 ——
 * renderPreview 若把它们全量拼进 <ul>，就是上万个 <li> + 数 MB HTML，手机端基本假死。
 *
 * 所以：先按「模板」把同形状的诊断合并计数，再只渲染前 N 组，其余折叠成一行计数。
 * 纯函数、零依赖，浏览器与 Node 都能跑。
 */

/** 预览里最多渲染多少组（超出的折叠成一行计数） */
export const PREVIEW_GROUP_LIMIT = 20;

/**
 * 把一条诊断文本归一化成「模板」：去掉行号前缀、把引号里的具体片段换成「…」。
 * 例：`L1234: 角色卡区块内无法归属的文本：「雨点敲在玻璃上」` → `角色卡区块内无法归属的文本：「…」`
 * @param {string} message
 */
export function diagnosticTemplate(message) {
    return String(message ?? '')
        .replace(/^L\d+[:：]\s*/, '')
        .replace(/[「『][^」』]{0,200}[」』]/g, '「…」')
        .trim();
}

/**
 * 按模板分组。
 * @param {string[]} messages 诊断文本（可含 `L123:` 行号前缀）
 * @param {number} [limit] 最多返回多少组
 * @returns {{groups: {template:string,text:string,count:number,firstLine:(number|null)}[], total:number, shown:number, hidden:number}}
 */
export function groupDiagnostics(messages, limit = PREVIEW_GROUP_LIMIT) {
    const list = Array.isArray(messages) ? messages.filter(m => String(m ?? '').trim()) : [];
    const map = new Map();
    for (const raw of list) {
        const text = String(raw);
        const lineMatch = text.match(/^L(\d+)[:：]\s*/);
        const key = diagnosticTemplate(text);
        const hit = map.get(key);
        if (hit) {
            hit.count++;
        } else {
            map.set(key, { template: key, text, count: 1, firstLine: lineMatch ? Number(lineMatch[1]) : null });
        }
    }
    const all = [...map.values()];
    const max = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : PREVIEW_GROUP_LIMIT;
    const groups = all.slice(0, max);
    const shown = groups.reduce((n, g) => n + g.count, 0);
    return { groups, total: list.length, shown, hidden: list.length - shown };
}
