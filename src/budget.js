/**
 * budget.js —— 输入体量预算：一次「AI 适配」到底能喂进去多少字。
 *
 * 起因（用户实测反馈）：「试过复制整本小说过去，结果前端直接卡死了」。
 * 根因不在浏览器、也不在解析（实测 50 万字 parse 只花 7 ms、落位自检 27 ms），而在**结构上注定失败**：
 *   · 两条通道都把输出预算写死 `ST_MAX_OUTPUT_TOKENS = 8192`（见 index.js）；
 *   · 提示词要求「原文每一行都要有落点、不得遗漏」⇒ 输入与输出近似 1:1；
 *   · 于是单次能成功转换的素材上限就是 8192 tokens ≈ 约 1.2 万汉字；
 *   · 超过它的素材只会被截断，再乘 3 次重试 × 每次 180 s 超时 = 最长约 9 分钟的“无响应”。
 *
 * 所以把判断前移到**发起请求之前**：软阈值给一次二次确认，硬阈值直接拒绝并引导分段。
 * 纯函数、零依赖，浏览器与 Node 都能跑（L0 单测见 .cardlore-test/budget-guard.mjs）。
 */

/** 中文保守估算：约 1.5 字 / token（只用于给用户一个量级，不当精确值） */
export const CHARS_PER_TOKEN = 1.5;

/**
 * 单次输出预算，必须与 index.js 的 `ST_MAX_OUTPUT_TOKENS` 一致。
 * 改那边记得同步这边（budget-guard.mjs 会对着 index.js 源码反查这一条）。
 */
export const OUTPUT_TOKEN_BUDGET = 8192;

/** 软阈值：超过它已有明显截断风险，仍允许用户二次确认后继续 */
export const SOFT_INPUT_CHARS = 12000;

/** 硬阈值：超过它几乎必然失败，直接拒绝发起 AI 适配（「解析预览」「导出」不受此限） */
export const HARD_INPUT_CHARS = 40000;

/** 字数 → token 量级估算（向上取整，宁可高估） */
export function estimateTokens(chars) {
    const n = Number(chars);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.ceil(n / CHARS_PER_TOKEN);
}

/** 建议分成几段（每段不超过软阈值；空文本算 1 段） */
export function suggestChunks(chars) {
    const n = Number(chars);
    if (!Number.isFinite(n) || n <= 0) return 1;
    return Math.max(1, Math.ceil(n / SOFT_INPUT_CHARS));
}

/**
 * 给用户看的说明。ok 级别返回空串（不要用无意义的提示占状态栏）。
 * @param {'ok'|'warn'|'block'} level
 * @param {{chars: number, tokens: number, chunks: number}} info
 */
export function budgetMessage(level, { chars, tokens, chunks }) {
    if (level === 'warn') {
        return `素材 ${chars} 字（约 ${tokens} tokens）：单次输出上限约 ${OUTPUT_TOKEN_BUDGET} tokens，输入与输出近似 1:1，很可能被截断并触发多次重试。建议分成 ${chunks} 段（每段 ${SOFT_INPUT_CHARS} 字以内）依次适配。`;
    }
    if (level === 'block') {
        return `素材 ${chars} 字（约 ${tokens} tokens）远超单次上限（约 ${SOFT_INPUT_CHARS} 字 / ${OUTPUT_TOKEN_BUDGET} tokens 输出）：适配几乎必然截断，且最长会等 3 轮 × 180 秒。请分成 ${chunks} 段后再适配；只想先看结构可以用「解析预览」或「导出 JSON」。`;
    }
    return '';
}

/**
 * 对合并后的输入文本做体量分级。
 * @param {string} text 输入框 + 素材合并后的全文
 * @returns {{chars:number, lines:number, tokens:number, chunks:number, level:'ok'|'warn'|'block', message:string}}
 */
export function classifyInputBudget(text) {
    const s = String(text ?? '');
    const chars = s.length;
    const lines = chars ? s.split(/\r?\n/).length : 0;
    const tokens = estimateTokens(chars);
    const chunks = suggestChunks(chars);
    const level = chars > HARD_INPUT_CHARS ? 'block' : chars > SOFT_INPUT_CHARS ? 'warn' : 'ok';
    return { chars, lines, tokens, chunks, level, message: budgetMessage(level, { chars, tokens, chunks }) };
}
