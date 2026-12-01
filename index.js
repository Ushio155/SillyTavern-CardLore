/**
 * index.js — CardLore 角色卡·世界书生成器（SillyTavern 1.18.0 第三方扩展入口）
 *
 * 功能：
 *  - 「新建角色」左侧「一键生成」按钮 + 「扩展程序」菜单图标 → 打开生成器弹窗
 *  - 「AI 适配」按钮（解析预览左侧）：通过 OpenAI 兼容接口把任意原始文本整理成插件格式
 *  - 粘贴「特定格式」文本 → 解析预览（角色卡字段 / 世界书条目 / 校验报告）
 *  - 一键应用：保存独立世界书 + 导入角色卡（含 extensions.world 绑定）
 *  - 世界书补充：从大段素材里抽取条目，追加进**已有**世界书，或**只新建**一本世界书（都不创建角色卡）
 *  - 导出 JSON（角色卡 V2 / 世界书）
 */
import { selectCharacterById, saveSettingsDebounced } from '../../../../script.js';
import { oai_settings } from '../../../openai.js';
import { extension_settings, getContext } from '../../../extensions.js';
import { escapeHtml } from '../../../utils.js';
import { parse } from './src/parser.js';
import { buildCard, buildBook } from './src/builder.js';
import { applyToST, downloadJson, applyEntriesToWorldbook, createWorldbookWithEntries } from './src/writer.js';
import { readSourceFile, isSupportedSourceFile, MAX_SOURCE_FILE_SIZE } from './src/filetext.js';
import { buildOutputText, collectMissingLines, isFidelityAlarm } from './src/fidelity.js';
import { classifyInputBudget, estimateTokens, SOFT_INPUT_CHARS, HARD_INPUT_CHARS } from './src/budget.js';
import { groupDiagnostics, PREVIEW_GROUP_LIMIT } from './src/diagnostics.js';
import { makeLastCreated, findResidue, describeResidue, residueNote } from './src/residue.js';
import {
    entriesOf,
    entryTitle,
    entryKeywords,
    buildReferenceBlock,
    constantCostWarning,
    classifyAgainstExisting,
    stripExtractMeta,
    extractionWarnings,
    fingerprintWorldbook,
    worldbookDigest,
    validateBookName,
    findExistingBookName,
    mergeBatchEntries,
    describeBatchMerges,
} from './src/worldbook.js';
// index.js 在 .../public/scripts/extensions/third-party/<插件>/ 下：三级上溯到 public/scripts（与上面的 openai.js 同级）
import { loadWorldInfo, updateWorldInfoList, world_names } from '../../../world-info.js';
import { splitIntoChunks, mergeChunkAsts, MAX_CHUNKS, CHUNK_TARGET_CHARS } from './src/chunker.js';
import {
    DEFAULT_AI_PROMPT,
    DEFAULT_AI_PROMPT_VERSION,
    buildAiMessages,
    isConversionOutput,
    isChunkOutput,
    extractMaterialTitle,
    pickBetterOutput,
    looksTruncated,
    acceptContinuation,
    stripCodeFence,
    isFaithfulConversion,
    retentionRatio,
    toneDriftReport,
    MIN_RETENTION,
    REPAIR_SYSTEM_SUFFIX,
    EMPTY_OUTPUT_SUFFIX,
    CONTINUE_INSTRUCTION,
    fixOutputName,
    DEFAULT_EXTRACT_PROMPT,
    buildExtractMessages,
    isEntryOutput,
    countEntryBlocks,
    EXTRACT_REPAIR_SUFFIX,
    EXTRACT_EMPTY_SUFFIX,
    restorablePrompt,
    consumeRestoredPrompt,
} from './src/aiprompt.js';

const MODULE_NAME = 'CardLore';

const DEFAULT_SETTINGS = {
    bookNameSuffix: '的世界书',
    confirmBeforeCreate: true,
    /** 世界书补充：是否把「现有条目目录」发给模型用于去重（默认开，多消耗输入 token，只提示不拦截） */
    wbDedupe: true,
    /**
     * 世界书补充：同一批次里出现两次的**同名**条目是否自动合并成一条（默认开）。
     * 只认同名 —— 按关键词合并会把两个不同对象揉成一条，那种错误用户看不出来。
     */
    wbBatchMerge: true,
    /**
     * 上一次成功创建的东西（`{charName, avatar, bookName, at}`，见 src/residue.js）。
     * 只用来在下次动手之前提醒"上一版还在"，不做任何自动删除 —— 删卡删书必须用户自己决定。
     */
    lastCreated: null,
};

/**
 * AI 适配默认提示词 / 消息分层 / 输出守卫 → 见 src/aiprompt.js
 * （v7 起提示词与守卫逻辑独立成模块：素材隔离规则 + 区块标记 + 尾部锚定 + 格式守卫 + 修复重试）
 */
const DEFAULT_AI_SETTINGS = {
    apiUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-5.4-nano',
    prompt: DEFAULT_AI_PROMPT,
    promptVersion: DEFAULT_AI_PROMPT_VERSION,
    /** 升级默认提示词时被顶掉的自定义提示词副本（原来是 undefined，"有副本"本身是个状态） */
    promptSuperseded: '',
    /** 调用方式：'st' = 直接使用 ST「API 连接」（免填 Key）；'custom' = 用下面填写的自定义接口 */
    apiMode: '',
    /** 精简卡面：只改落点（细节移进世界书条目），不删内容 —— 条款见 aiprompt.js 的 LEAN_CARD_SUFFIX */
    leanCard: false,
    /** 风格样例：一段语体参考（只学语气，不学内容），随 user 层发送，可为空 */
    styleSample: '',
};

/** 「默认方案」名称：直接使用 ST「API 连接」里的模型与额度 */
const ST_PRESET_NAME = '默认方案';

/**
 * ST「API 连接」来源 → 展示名 / 模型字段名 / 默认接口地址。
 * 字段名与 ST public/scripts/openai.js 的 getChatCompletionModel() 保持一致；
 * 地址仅用于「自定义接口」模式的预填参考。
 */
const ST_SOURCES = {
    openai: { label: 'OpenAI', field: 'openai_model', url: 'https://api.openai.com/v1' },
    claude: { label: 'Claude', field: 'claude_model', url: 'https://api.anthropic.com' },
    makersuite: { label: 'Google AI Studio', field: 'google_model', url: 'https://generativelanguage.googleapis.com' },
    vertexai: { label: 'Vertex AI', field: 'vertexai_model', url: '' },
    openrouter: { label: 'OpenRouter', field: 'openrouter_model', url: 'https://openrouter.ai/api/v1' },
    ai21: { label: 'AI21', field: 'ai21_model', url: 'https://api.ai21.com/studio/v1' },
    mistralai: { label: 'MistralAI', field: 'mistralai_model', url: 'https://api.mistral.ai/v1' },
    custom: { label: '自定义（OpenAI 兼容）', field: 'custom_model', url: '' },
    cohere: { label: 'Cohere', field: 'cohere_model', url: 'https://api.cohere.com/v1' },
    perplexity: { label: 'Perplexity', field: 'perplexity_model', url: 'https://api.perplexity.ai' },
    groq: { label: 'Groq', field: 'groq_model', url: 'https://api.groq.com/openai/v1' },
    electronhub: { label: 'ElectronHub', field: 'electronhub_model', url: 'https://api.electronhub.ai/v1' },
    chutes: { label: 'Chutes', field: 'chutes_model', url: 'https://llm.chutes.ai/v1' },
    nanogpt: { label: 'NanoGPT', field: 'nanogpt_model', url: 'https://nano-gpt.com/api/v1' },
    deepseek: { label: 'DeepSeek', field: 'deepseek_model', url: 'https://api.deepseek.com' },
    aimlapi: { label: 'AIMLAPI', field: 'aimlapi_model', url: 'https://api.aimlapi.com/v1' },
    xai: { label: 'xAI（Grok）', field: 'xai_model', url: 'https://api.x.ai/v1' },
    pollinations: { label: 'Pollinations', field: 'pollinations_model', url: 'https://text.pollinations.ai/openai' },
    moonshot: { label: 'Moonshot（Kimi）', field: 'moonshot_model', url: 'https://api.moonshot.cn/v1' },
    fireworks: { label: 'Fireworks', field: 'fireworks_model', url: 'https://api.fireworks.ai/inference/v1' },
    cometapi: { label: 'CometAPI', field: 'cometapi_model', url: 'https://api.cometapi.com/v1' },
    azure_openai: { label: 'Azure OpenAI', field: 'azure_openai_model', url: '' },
    zai: { label: '智谱 GLM', field: 'zai_model', url: 'https://open.bigmodel.cn/api/paas/v4' },
    siliconflow: { label: '硅基流动 SiliconFlow', field: 'siliconflow_model', url: 'https://api.siliconflow.cn/v1' },
    minimax: { label: 'MiniMax', field: 'minimax_model', url: 'https://api.minimax.io/v1' },
    workers_ai: { label: 'Cloudflare Workers AI', field: 'workers_ai_model', url: '' },
};

/**
 * AI 接口预设方案（OpenAI 兼容），点击一键填入接口地址与模型。
 * 首项为「默认方案」：不填地址与 Key，直接借用 ST「API 连接」。
 * 各家 models[0] = 默认填入的当前最具性价比模型（2026-06 整理）。
 */
const AI_PRESETS = [
    { name: ST_PRESET_NAME, st: true, url: '', models: [], note: '借用 ST「API 连接」的模型与额度，免填地址和 Key（推荐）' },
    { name: 'DeepSeek', url: 'https://api.deepseek.com', models: ['deepseek-flash', 'deepseek-v4-flash'], note: '官方直连，flash 最便宜' },
    { name: 'OpenAI', url: 'https://api.openai.com/v1', models: ['gpt-5.4-nano', 'gpt-5.4-mini', 'gpt-5.4'], note: '官方接口，nano 最便宜' },
    { name: 'Moonshot（Kimi）', url: 'https://api.moonshot.cn/v1', models: ['kimi-k2-turbo-preview', 'kimi-k2-0905-preview', 'kimi-latest'], note: '国内直连，turbo 性价比高' },
    { name: '阿里云百炼（通义千问）', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-flash', 'qwen3.5-flash', 'qwen-plus'], note: '阿里云兼容端点，flash 有免费额度' },
    { name: '智谱 GLM', url: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-4.7-flash', 'glm-4.6', 'glm-4.5-air'], note: '国内直连，glm-4.7-flash 免费' },
    { name: '硅基流动 SiliconFlow', url: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V4-Flash', 'deepseek-ai/DeepSeek-V3.2-Exp', 'Qwen/Qwen3-30B-A3B-Instruct-2507'], note: '聚合多家开源模型，部分免费' },
    { name: 'Groq', url: 'https://api.groq.com/openai/v1', models: ['openai/gpt-oss-20b', 'llama-3.3-70b-versatile'], note: '极速推理，有免费额度' },
    { name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', models: ['deepseek/deepseek-v4-flash', 'deepseek/deepseek-v4-flash:free', 'openai/gpt-oss-20b'], note: '聚合平台，:free 后缀为免费版' },
    { name: '本地 Ollama', url: 'http://localhost:11434/v1', models: ['qwen3:8b', 'llama3.1'], note: '本机免费，需先安装 Ollama' },
];

/** 一次「AI 适配」最多请求几次（守卫未通过时追加修正层重试） */
const MAX_AI_ATTEMPTS = 3;

/** ST 内置请求的单次输出上限（转换任务输出较长；推理模型的思维链也占这个额度） */
const ST_MAX_OUTPUT_TOKENS = 8192;

/**
 * 读取 ST「API 连接」当前使用的来源与模型。
 * @returns {{source: string, label: string, model: string, url: string, ok: boolean}}
 */
function stConnectionInfo() {
    const source = String(oai_settings?.chat_completion_source || '');
    const meta = ST_SOURCES[source];
    let model = meta ? String(oai_settings?.[meta.field] || '') : '';
    // OpenRouter 选了「使用网站」时没有固定模型名
    if (source === 'openrouter' && model === 'OR_Website') model = '';
    const url = source === 'custom' ? String(oai_settings?.custom_url || '') : (meta?.url || '');
    return {
        source,
        label: meta?.label || source || '未选择',
        model,
        url,
        ok: Boolean(source && model),
    };
}

const SAMPLE_TEXT = `【角色卡】
名称: 林晚
标签: 武侠、江湖、剑客
版本: 1.0.0
描述: 青冥剑主，天机阁首席剑客，人称"月下青冥"。
  面冷心热，信奉"剑不轻出，出必见血"。
人格: 冷静克制、重诺守约、轻微毒舌
开场白: 月光下，你撞见了她拭剑的身影。"阁中弟子？报上名来。"
示例对话: <START>
  林晚: 剑指的不是人，是人心。
  你: 那你的剑，现在指着什么？
  林晚: 天机阁的规矩。你越界了。
场景: 深夜，青云峰顶，天机阁后山的剑坪。

【世界书】
### 条目：青冥剑
关键词: 青冥剑; 青冥; 名剑之首
位置: before_char
顺序: 120
内容: 上古名剑，剑身泛青，出鞘有龙吟。认主林晚。

### 条目：天机阁
关键词: 天机阁; 阁主
常量: 是
内容: 武林最神秘的情报组织，楼阁悬于青云峰绝壁。
  阁中弟子以星位为号。`;

/** 最近一次「解析+构建」结果 */
let lastResult = null;
/** 应用按钮防误触：arm 状态 */
let applyArmed = false;
/** 「素材偏大」时的二次确认（与 applyArmed 同一套交互习惯：再点一次才真的发请求） */
let aiBudgetArmed = false;
/** 「导入素材」已添加的文件（含抽取文本，与输入框文本合并参与解析/AI 适配） */
let materials = [];
/** 素材数量上限 */
const MAX_MATERIALS = 20;
/** 一次性的「AI 适配完成」提示（由 onAiConvert 写入、onParse 显示后清除） */
let lastAiNote = '';
/** 本次会话里是否真的建出过"第二份"（决定「上一版还在」提示条要不要常驻，见 refreshResidueNote） */
let residueDupThisSession = false;

jQuery(async function () {
    const settings = (extension_settings[MODULE_NAME] = extension_settings[MODULE_NAME] || {});
    // ⚠️ 只补齐**缺失**字段，绝不能把默认值盖到已存值上。
    // 曾经的写法是 `Object.assign(settings, DEFAULT_SETTINGS, settings)` —— 第三个参数就是 target 本身，
    // 而它此时已经被默认值覆盖过了，所以那次回填是**空操作**：结果是 `bookNameSuffix` /
    // `confirmBeforeCreate` 每次加载都被重置为默认值，并在下一次 saveSettings 时把默认值写回磁盘，
    // 用户改的命名后缀会**永久丢失**。对照组：下面 `settings.ai` 的写法是对的（target 是新的 `{}`）。
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (settings[key] === undefined) settings[key] = value;
    }
    settings.ai = Object.assign({}, DEFAULT_AI_SETTINGS, settings.ai || {});
    // 默认提示词升级迁移：版本号不一致时用新版默认提示词覆盖。
    // 被顶掉的旧提示词先留一份副本（用户改过提示词时这就是唯一的找回途径；「重置默认提示词」只会恢复默认值，找不回它）
    if (settings.ai.promptVersion !== DEFAULT_AI_PROMPT_VERSION) {
        if (settings.ai.prompt && settings.ai.prompt !== DEFAULT_AI_PROMPT) {
            settings.ai.promptSuperseded = settings.ai.prompt;
        }
        settings.ai.prompt = DEFAULT_AI_PROMPT;
        settings.ai.promptVersion = DEFAULT_AI_PROMPT_VERSION;
    }
    // 预填「自定义接口」模式的地址与模型：取自 ST「API 连接」当前来源，最后兜底到默认值。
    // 注意：这只是给「自定义接口」模式做参考预填，不影响「默认方案」（调用时实时读取 ST 设置）
    const stConn = stConnectionInfo();
    if (!settings.ai.apiUrl) {
        settings.ai.apiUrl = stConn.url
            || String(oai_settings?.custom_url || '')
            || String(oai_settings?.reverse_proxy || '')
            || DEFAULT_AI_SETTINGS.apiUrl;
    }
    if (!settings.ai.model) {
        settings.ai.model = stConn.model || DEFAULT_AI_SETTINGS.model;
    }
    // 调用方式：首次使用（还没保存过）时，只要 ST「API 连接」可用就用「默认方案」
    if (settings.ai.apiMode !== 'st' && settings.ai.apiMode !== 'custom') {
        settings.ai.apiMode = (stConn.ok && !settings.ai.apiKey) ? 'st' : 'custom';
    }

    addQuickCreateButton();
    addWandMenuButton();
    addSettingsBlock();
});

/* ---------------- 入口 UI ---------------- */

/**
 * 「新建角色」按钮（#rm_button_create）左侧的一键生成入口。
 * 悬停 title 提示「一键生成」；点击打开生成器弹窗。
 */
function addQuickCreateButton() {
    const $btn = $(
        '<div id="cardlore_quick_button" class="menu_button fa-solid fa-wand-magic-sparkles" ' +
        'title="一键生成" data-i18n="[title]一键生成"></div>',
    );
    $('#rm_button_create').before($btn);
    $btn.on('click', openPopup);
}

/**
 * 在「扩展程序」菜单（#extensionsMenu，魔法棒下拉）中挂一个图标入口。
 * #extensionsMenu 由 ST 的 addExtensionsButtonAndMenu() 注入，可能在扩展加载后才出现，
 * 故用轮询等待；ST 侧 menuInterval 每秒检查菜单可见项并自动显示魔法棒按钮。
 */
function addWandMenuButton() {
    const tryInject = () => {
        const menu = document.getElementById('extensionsMenu');
        if (!menu || document.getElementById('cardlore_wand_container')) return false;

        const container = document.createElement('div');
        container.id = 'cardlore_wand_container';
        container.classList.add('extension_container');

        const icon = document.createElement('div');
        icon.className = 'fa-solid fa-wand-magic-sparkles extensionsMenuExtensionButton';
        icon.title = 'CardLore 角色卡·世界书生成器';
        icon.dataset.i18n = '[title]CardLore 角色卡·世界书生成器';
        icon.addEventListener('click', openPopup);

        container.appendChild(icon);
        menu.appendChild(container);
        return true;
    };

    if (tryInject()) return;
    const timer = setInterval(() => {
        if (tryInject()) clearInterval(timer);
    }, 500);
}

function addSettingsBlock() {
    const settings = extension_settings[MODULE_NAME];
    const html = `
        <div id="cardlore_container" class="extension_container">
            <div class="inline-drawer" id="cardlore_settings_drawer">
                <div class="inline-drawer-toggle inline-drawer-header" id="cardlore_settings_toggle">
                    <span class="flex-container alignItemsCenter flexGap5 flexGrow">
                        <b data-i18n="CardLore：角色卡·世界书生成器">CardLore：角色卡·世界书生成器</b>
                        <button id="cardlore_quick_create" type="button" class="menu_button menu_button_icon" title="一键生成角色卡与世界书">
                            <i class="fa-solid fa-wand-magic-sparkles"></i>
                            <span data-i18n="一键生成">一键生成</span>
                        </button>
                    </span>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <small data-i18n="粘贴「特定格式」文本，自动识别区块生成角色卡与世界书。">粘贴「特定格式」文本，自动识别区块生成角色卡与世界书。</small>
                    <label class="checkbox_label flex-container" for="cardlore_confirm_create">
                        <input id="cardlore_confirm_create" type="checkbox">
                        <span data-i18n="应用前二次确认">应用前二次确认</span>
                    </label>
                    <div class="flex-container flexGap5 alignItemsCenter">
                        <label for="cardlore_book_suffix" data-i18n="世界书命名后缀">世界书命名后缀</label>
                        <input id="cardlore_book_suffix" type="text" class="text_pole widthNatural" value="${escapeHtml(settings.bookNameSuffix)}">
                    </div>
                </div>
            </div>
        </div>`;
    $('#extensions_settings').append(html);

    // 「一键生成」：标题栏内始终可见，点击直接打开生成器，且不触发展开/收起
    $('#cardlore_quick_create').on('click', function (e) {
        e.stopPropagation();
        openPopup();
    });

    $('#cardlore_confirm_create').prop('checked', settings.confirmBeforeCreate).on('change', function () {
        settings.confirmBeforeCreate = $(this).prop('checked');
        saveSettingsDebounced();
    });
    $('#cardlore_book_suffix').on('input', function () {
        settings.bookNameSuffix = String($(this).val() || '');
        saveSettingsDebounced();
    });
}

/* ---------------- 弹窗 ---------------- */

function openPopup() {
    const existing = $('#cardlore_popup');
    if (existing.length) {
        existing.show();
        // 「默认方案」展示的是 ST「API 连接」实时状态，每次打开都刷新一遍
        $('#cardlore_ai_presets_body').html(renderPresetsHtml());
        applyAiMode(extension_settings[MODULE_NAME].ai.apiMode === 'custom' ? 'custom' : 'st', { save: false, announce: false });
        // 世界书列表可能在别处被改过（新建/删除/重命名），每次打开都重新读一遍
        refreshWorldbookSelect();
        // 角色/世界书也可能在别处被删过：上一版还在不在、有没有被顶掉的提示词，每次打开都重新判一遍
        refreshResidueNote();
        renderRestorePromptButton();
        return;
    }

    const popup = $(`
        <div id="cardlore_popup" class="cardlore_popup">
            <div class="cardlore_panel">
                <div class="cardlore_header">
                    <span><i class="fa-solid fa-wand-magic-sparkles"></i>&nbsp;CardLore 角色卡·世界书生成器</span>
                    <span id="cardlore_close" class="cardlore_close fa-solid fa-xmark" title="关闭"></span>
                </div>
                <div class="cardlore_body">
                    <div class="cardlore_hint">
                        粘贴「特定格式」文本（【角色卡】/【世界书】/【角色书】区块 + 键: 值 + ### 条目：名称）。
                        <a id="cardlore_load_sample" href="javascript:void(0)">载入示例</a>
                        <span class="cardlore_hint_sep">｜</span>
                        <a id="cardlore_import_material" class="cardlore_import_link" href="javascript:void(0)" title="支持 .txt/.md/.docx，可多选；素材与输入框文本合并参与「解析预览」与「AI 适配」">导入素材</a>
                    </div>
                    <div class="cardlore_input_wrap">
                        <textarea id="cardlore_input" class="text_pole cardlore_input" placeholder="在此粘贴角色设定文本，或输入设定文本进行「AI适配」…"></textarea>
                        <div id="cardlore_expand" class="menu_button cardlore_expand" title="展开全屏编辑" data-i18n="[title]展开全屏编辑"><i class="fa-solid fa-expand"></i>&nbsp;展开</div>
                    </div>
                    <div id="cardlore_materials" class="cardlore_materials" style="display:none;"></div>
                    <div id="cardlore_budget" class="cardlore_budget" style="display:none;"></div>
                    <div id="cardlore_residue" class="cardlore_residue" style="display:none;"></div>
                    <div class="cardlore_toolbar">
                        <div id="cardlore_ai" class="menu_button"><i class="fa-solid fa-robot"></i>&nbsp;AI 适配</div>
                        <div id="cardlore_parse" class="menu_button">解析预览</div>
                        <div id="cardlore_apply" class="menu_button menu_button_primary">应用：创建角色+世界书</div>
                        <div id="cardlore_export" class="menu_button">导出 JSON</div>
                        <div id="cardlore_clear" class="menu_button"><i class="fa-solid fa-eraser"></i>&nbsp;清空预览</div>
                    </div>
                    <div class="cardlore_ai_settings">
                        <div id="cardlore_ai_toggle" class="cardlore_ai_toggle"><i class="fa-solid fa-gear"></i>&nbsp;AI 接口设置（可折叠）<span id="cardlore_ai_mode_badge" class="cardlore_ai_mode_badge"></span></div>
                        <div id="cardlore_ai_settings_body" class="cardlore_ai_settings_body" style="display: none;">
                            <div class="cardlore_ai_presets">
                                <div id="cardlore_ai_presets_toggle" class="cardlore_ai_presets_toggle"><i class="fa-solid fa-list"></i>&nbsp;预设方案（点击展开，一键填入地址与模型）</div>
                                <div id="cardlore_ai_presets_body" class="cardlore_ai_presets_body" style="display: none;"></div>
                            </div>
                            <div class="cardlore_ai_mode">
                                <span class="cardlore_ai_mode_label">调用方式</span>
                                <div class="cardlore_ai_mode_row">
                                    <div id="cardlore_ai_mode_st" class="menu_button cardlore_ai_mode_btn" title="免填接口地址与 Key，直接使用 ST「API 连接」里的模型与额度">使用 ST 当前连接</div>
                                    <div id="cardlore_ai_mode_custom" class="menu_button cardlore_ai_mode_btn" title="自己填写 OpenAI 兼容接口地址、Key 与模型">自定义接口</div>
                                </div>
                                <div id="cardlore_ai_st_hint" class="cardlore_ai_st_hint"></div>
                            </div>
                            <div class="cardlore_ai_custom_row flex-container flexGap5 alignItemsCenter">
                                <label for="cardlore_ai_url">接口地址</label>
                                <input id="cardlore_ai_url" type="text" class="text_pole flex1" placeholder="自定义 OpenAI 兼容地址（自动补 /chat/completions）">
                            </div>
                            <div class="cardlore_ai_custom_row flex-container flexGap5 alignItemsCenter">
                                <label for="cardlore_ai_key">API Key</label>
                                <input id="cardlore_ai_key" type="password" class="text_pole flex1" placeholder="sk-…（可留空）">
                            </div>
                            <div class="cardlore_ai_custom_row flex-container flexGap5 alignItemsCenter">
                                <label for="cardlore_ai_model">模型</label>
                                <input id="cardlore_ai_model" type="text" class="text_pole flex1" placeholder="gpt-5.4-nano">
                            </div>
                            <label for="cardlore_ai_prompt">提示词（AI 适配格式用，可自行修改）</label>
                            <textarea id="cardlore_ai_prompt" class="text_pole cardlore_ai_prompt"></textarea>
                            <label class="checkbox_label cardlore_ai_lean_label" for="cardlore_ai_lean" title="只改落点、不删内容：卡面只留身份/性格/说话方式/场景锚点，其余细节整段移进世界书条目">
                                <input type="checkbox" id="cardlore_ai_lean">
                                <span>精简卡面（细节落世界书，卡面只留「演这个角色必须知道的」）</span>
                            </label>
                            <label for="cardlore_ai_style">风格样例（可选：贴一段想要的口吻，只学语气，不学内容）</label>
                            <textarea id="cardlore_ai_style" class="text_pole cardlore_ai_style" placeholder="例：贴两三句某种语体的原文，转换结果照这个声口写（可以为空）"></textarea>
                            <div class="cardlore_toolbar">
                                <div id="cardlore_ai_save" class="menu_button">保存设置</div>
                                <div id="cardlore_ai_reset" class="menu_button">重置默认提示词</div>
                                <div id="cardlore_ai_restore" class="menu_button disabled" title="把上次升级默认提示词时被顶掉的那份自定义提示词填回上面的输入框">恢复上次的提示词</div>
                            </div>
                        </div>
                    </div>
                    <div id="cardlore_wb" class="cardlore_wb">
                        <div id="cardlore_wb_toggle" class="cardlore_wb_toggle">
                            <i class="fa-solid fa-book"></i>&nbsp;世界书补充（追加进已有世界书，或新建一本独立的，都不新建角色卡）
                        </div>
                        <div id="cardlore_wb_body" class="cardlore_wb_body" style="display:none;">
                            <div class="cardlore_wb_row">
                                <label for="cardlore_wb_select">目标世界书</label>
                                <select id="cardlore_wb_select" class="text_pole cardlore_wb_select"></select>
                                <div id="cardlore_wb_refresh" class="menu_button cardlore_wb_refresh" title="重新读取世界书列表">刷新</div>
                            </div>
                            <div id="cardlore_wb_newname_row" class="cardlore_wb_row" style="display:none;">
                                <label for="cardlore_wb_newname">新书名字</label>
                                <input id="cardlore_wb_newname" class="text_pole cardlore_wb_newname" type="text" maxlength="64" placeholder="例：青岚宗设定集（同名书不会被覆盖）">
                            </div>
                            <div id="cardlore_wb_book" class="cardlore_wb_book"></div>
                            <div id="cardlore_wb_constant" class="cardlore_wb_warn" style="display:none;"></div>
                            <div class="cardlore_wb_row">
                                <label class="checkbox_label cardlore_wb_dedupe_label" for="cardlore_wb_dedupe">
                                    <input type="checkbox" id="cardlore_wb_dedupe">
                                    <span>参考现有条目去重</span>
                                </label>
                                <a id="cardlore_wb_digest" class="cardlore_wb_link" href="javascript:void(0)">查看目录预览</a>
                            </div>
                            <div class="cardlore_wb_row">
                                <label class="checkbox_label cardlore_wb_merge_label" for="cardlore_wb_merge" title="同一批次里出现两次的同名条目并成一条：内容按行去重拼接、关键词取并集。只认同名 —— 按关键词合并会把两个不同对象揉成一条">
                                    <input type="checkbox" id="cardlore_wb_merge">
                                    <span>跨段同名条目合并</span>
                                </label>
                            </div>
                            <div id="cardlore_wb_hint" class="cardlore_wb_hint"></div>
                            <div id="cardlore_wb_digest_box" class="cardlore_wb_digest" style="display:none;"></div>
                            <div class="cardlore_wb_tools">
                                <div id="cardlore_wb_run" class="menu_button menu_button_primary"><i class="fa-solid fa-robot"></i>&nbsp;生成条目</div>
                                <div id="cardlore_wb_apply" class="menu_button"><i class="fa-solid fa-file-import"></i>&nbsp;应用到世界书</div>
                                <div id="cardlore_wb_clear" class="menu_button">清空</div>
                            </div>
                            <div id="cardlore_wb_preview" class="cardlore_wb_preview"></div>
                        </div>
                    </div>
                    <div id="cardlore_status" class="cardlore_status"></div>
                    <div id="cardlore_preview" class="cardlore_preview"></div>
                </div>
            </div>
            <div id="cardlore_expand_overlay" class="cardlore_expand_overlay" style="display:none;">
                <div class="cardlore_expand_header">
                    <span class="cardlore_expand_title"><i class="fa-solid fa-expand"></i>&nbsp;原始文本 · 全屏编辑</span>
                    <div class="cardlore_expand_actions">
                        <div id="cardlore_expand_parse" class="menu_button"><i class="fa-solid fa-wand-magic-sparkles"></i>&nbsp;解析预览</div>
                        <div id="cardlore_expand_close" class="menu_button menu_button_primary">完成</div>
                    </div>
                </div>
                <textarea id="cardlore_expand_input" class="cardlore_expand_input" placeholder="在此编辑原始文本…"></textarea>
            </div>
        </div>`);
    $('body').append(popup);

    $('#cardlore_close').on('click', () => popup.hide());
    popup.on('click', function (e) {
        if (e.target === this) popup.hide(); // 点击遮罩关闭
    });
    $('#cardlore_load_sample').on('click', () => {
        $('#cardlore_input').val(SAMPLE_TEXT);
        refreshBudgetHint();
        setStatus('已载入示例文本，点击「解析预览」。', 'info');
    });
    $('#cardlore_import_material').on('click', openImportPopup);
    // 体量提示：粘贴/编辑/加素材后立刻告诉用户「这段素材一次适配装不装得下」
    $('#cardlore_input').on('input', scheduleBudgetHint);
    // 已添加素材 chips：点 × 移除
    $('#cardlore_materials').on('click', '.cardlore_material_rm', function () {
        const i = Number($(this).attr('data-i'));
        if (!Number.isInteger(i) || i < 0 || i >= materials.length) return;
        materials.splice(i, 1);
        reRenderMaterials();
        setStatus(materials.length ? `已移除素材，剩余 ${materials.length} 个。` : '已移除素材。', 'info');    });
    // 「AI 适配」是**双态按钮**：空闲 = 开始适配，进行中 = 取消。
    // 为什么不另加一个「取消」按钮：≤640px 的工具栏是按**5 个按钮**硬编码 order/flex 的
    // 三等宽两行布局（第一行 AI适配/解析预览/清空预览，第二行 导出JSON/应用），
    // 多出来的按钮没有 order 就是 `order:0`，会插到 AI 适配**前面**把整行挤错位。
    // 原地换文字 + 换图标则按钮数量恒定，PC 与手机的排列一个字都不用改。
    $('#cardlore_ai').on('click', () => {
        if (aiAbort) { onCancelBusy(); return; }
        // 写盘阶段按钮是 `.disabled`（CSS 的 pointer-events:none 挡真实点击）；
        // 这里再挡一道程序化点击，免得在写入 ST 的过程中又发起一轮 AI 适配
        if ($('#cardlore_ai').hasClass('disabled')) return;
        onAiConvert();
    });
    $('#cardlore_parse').on('click', onParse);
    $('#cardlore_apply').on('click', onApply);
    $('#cardlore_export').on('click', onExport);
    $('#cardlore_clear').on('click', onClearPreview);
    // 体量提示条里的「分块转换」链接是**每次刷新提示时重建**的，所以必须用委托绑定：
    // 直接 `.on('click')` 在元素上，提示一刷新（改一个字就会）就失效了
    $('#cardlore_budget').on('click', '#cardlore_budget_chunk', onAiChunked);
    renderAiButton();   // 以脚本为准复位双态按钮（静态 HTML 里也是空闲态，这里只是保证一致）

    // ---- 世界书补充（把素材追加进已有世界书；完全不碰「创建角色卡」那条路径） ----
    const wbSettings = extension_settings[MODULE_NAME];
    $('#cardlore_wb_toggle').on('click', () => {
        const $body = $('#cardlore_wb_body');
        const willShow = !$body.is(':visible');
        $body.slideToggle(160);
        // 展开时强制重读列表：用户很可能刚在 ST 世界书面板里新建/改名了一本书，
        // 而 world_names 这个内存数组不会自己更新 —— 用旧列表会让人"新建的书选不到"。
        if (willShow) refreshWorldbookSelect({ reload: true });
    });
    $('#cardlore_wb_dedupe')
        .prop('checked', wbSettings.wbDedupe !== false)
        .on('change', function () {
            wbSettings.wbDedupe = $(this).prop('checked');
            saveSettingsDebounced();
            updateWbHint();
            if ($('#cardlore_wb_digest_box').is(':visible')) renderWbDigestPreview();
        });
    // 跨段同名条目合并：切换后就地重算预览（预览是按上一次的开关算出来的，
    // 让用户"再点一次生成条目"既费 token 又容易被忘记 —— 模型输出还在 wbResult.rawText 里）
    $('#cardlore_wb_merge')
        .prop('checked', wbSettings.wbBatchMerge !== false)
        .on('change', function () {
            const on = $(this).prop('checked');
            wbSettings.wbBatchMerge = on;
            saveSettingsDebounced();
            if (!wbResult?.rawText) {
                setStatus(on
                    ? '已开启「跨段同名条目合并」：同一批次里的同名条目会并成一条（下次「生成条目」生效）。'
                    : '已关闭「跨段同名条目合并」：同名条目不再自动并，会标成「冲突」由你选。（下次「生成条目」生效）', 'info');
                return;
            }
            const rebuilt = buildExtractedEntries(wbResult.rawText, wbResult.material);
            if (rebuilt.error) { setStatus(rebuilt.error, 'error'); return; }
            wbResult = { ...wbResult, ...rebuilt };
            renderWbPreview();
            setStatus(on
                ? `已开启「跨段同名条目合并」：${describeBatchMerges(rebuilt.merges) || '本次条目不涉及同名合并。'}`
                : '已关闭「跨段同名条目合并」：同名条目不再自动并，标成「冲突」的那几条要你自己选新增或跳过。', 'info');
        });
    $('#cardlore_wb_select').on('change', () => { wbLoadTarget(); });
    // 新书名：边输边提示（空名字/非法字符/重名都在提示里说，不必等到点按钮才报错）
    $('#cardlore_wb_newname').on('input', () => { updateWbHint(); });
    $('#cardlore_wb_refresh').on('click', () => refreshWorldbookSelect({ reload: true }));
    $('#cardlore_wb_digest').on('click', () => {
        const $box = $('#cardlore_wb_digest_box');
        if ($box.is(':visible')) { $box.hide(); return; }
        renderWbDigestPreview();
        $box.show();
    });
    $('#cardlore_wb_run').on('click', onWbRun);
    $('#cardlore_wb_apply').on('click', onWbApply);
    $('#cardlore_wb_clear').on('click', () => {
        wbResult = null;
        $('#cardlore_wb_preview').empty();
        setStatus('已清空「世界书补充」的预览（世界书没有任何改动）。', 'info');
    });

    // 展开全屏编辑：打开时同步文本，编辑实时写回主输入框，Esc / 「完成」收起
    const $expandOverlay = $('#cardlore_expand_overlay');
    const $expandInput = $('#cardlore_expand_input');
    const openExpandEditor = () => {
        $expandInput.val($('#cardlore_input').val());
        $expandOverlay.show();
        $expandInput.focus();
    };
    const closeExpandEditor = () => {
        $('#cardlore_input').val($expandInput.val());
        $expandOverlay.hide();
        refreshBudgetHint();
    };
    $('#cardlore_expand').on('click', openExpandEditor);
    $('#cardlore_expand_close').on('click', closeExpandEditor);
    $('#cardlore_expand_parse').on('click', () => {
        $('#cardlore_input').val($expandInput.val());
        onParse();
        closeExpandEditor(); // 解析完自动收起，回到弹窗查看预览
    });
    $expandInput.on('input', () => { $('#cardlore_input').val($expandInput.val()); scheduleBudgetHint(); });
    $(document).on('keydown.cardloreExpand', e => {
        if (e.key === 'Escape' && $expandOverlay.is(':visible')) closeExpandEditor();
    });

    // AI 设置回填与交互
    const ai = extension_settings[MODULE_NAME].ai;
    $('#cardlore_ai_url').val(ai.apiUrl);
    $('#cardlore_ai_key').val(ai.apiKey);
    $('#cardlore_ai_model').val(ai.model);
    $('#cardlore_ai_prompt').val(ai.prompt);
    $('#cardlore_ai_style').val(ai.styleSample || '');
    $('#cardlore_ai_lean')
        .prop('checked', Boolean(ai.leanCard))
        .on('change', function () {
            const on = $(this).prop('checked');
            extension_settings[MODULE_NAME].ai.leanCard = on;
            saveSettingsDebounced();
            // 立刻说清"瘦身 ≠ 删内容"：用户最怕的就是细节被丢掉，而这里恰好不丢
            setStatus(on
                ? '已开启「精简卡面」：内容一行不少，只是把背景/势力/数值等细节从卡面移进世界书条目（下次「AI 适配」生效）。'
                : '已关闭「精简卡面」：卡面恢复原来的饱满写法（下次「AI 适配」生效）。', 'info');
        });
    $('#cardlore_ai_toggle').on('click', () => $('#cardlore_ai_settings_body').slideToggle(200));
    $('#cardlore_ai_save').on('click', saveAiSettings);
    $('#cardlore_ai_reset').on('click', resetAiPrompt);
    $('#cardlore_ai_restore').on('click', restoreAiPrompt);
    renderRestorePromptButton();
    refreshResidueNote();

    // 预设方案 + 调用方式：渲染 + 展开折叠 + 一键填入
    $('#cardlore_ai_presets_body').html(renderPresetsHtml());
    $('#cardlore_ai_presets_toggle').on('click', () => $('#cardlore_ai_presets_body').slideToggle(200));
    $('#cardlore_ai_mode_st').on('click', () => applyAiMode('st'));
    $('#cardlore_ai_mode_custom').on('click', () => applyAiMode('custom'));
    applyAiMode(ai.apiMode === 'custom' ? 'custom' : 'st', { save: false, announce: false });
    $('#cardlore_ai_presets_body').on('click', '.cardlore_ai_preset_use', function () {
        const presetName = $(this).closest('.cardlore_ai_preset').attr('data-preset');
        const preset = AI_PRESETS.find(p => p.name === presetName);
        if (!preset) return;
        if (preset.st) {
            applyAiMode('st', { announce: false });
            const info = stConnectionInfo();
            if (info.model) $('#cardlore_ai_model').val(info.model);
            setStatus(info.ok
                ? `「${ST_PRESET_NAME}」已启用：AI 适配将直接使用 ST「API 连接」的 ${info.label} · ${info.model}，接口地址与 Key 都不用填。`
                : `「${ST_PRESET_NAME}」已启用，但没读到 ST「API 连接」的模型：请先在 ST 顶部「API 连接」里选好模型，或改用「自定义接口」。`, info.ok ? 'info' : 'warn');
            return;
        }
        applyAiMode('custom', { announce: false });
        $('#cardlore_ai_url').val(preset.url);
        $('#cardlore_ai_model').val(preset.models[0]);
        setStatus(`已切到「自定义接口」并填入「${preset.name}」：${preset.url}，模型 ${preset.models[0]}（当前最具性价比）。填好 API Key 后点「保存设置」。`, 'info');
    });

    reRenderMaterials();
}

/* ---------------- 导入素材 ---------------- */

/** 待添加（弹窗内）的文件引用 */
let importPending = [];

/** 渲染输入框下方的「已添加素材」chips 行 */
function reRenderMaterials() {
    const $wrap = $('#cardlore_materials');
    if (!$wrap.length) return;
    if (!materials.length) {
        $wrap.hide().empty();
        refreshBudgetHint();
        return;
    }
    $wrap.empty();
    materials.forEach((m, i) => {
        const $chip = $(`<span class="cardlore_material_chip" title="已添加：${escapeHtml(m.name)}。点击 × 移除。"><i class="fa-solid fa-file-lines"></i>&nbsp;${escapeHtml(m.name)}<span class="cardlore_material_rm" data-i="${i}" title="移除该素材">×</span></span>`);
        $wrap.append($chip);
    });
    $wrap.show();
    refreshBudgetHint();
}

/** 打开「导入素材」弹窗 */
function openImportPopup() {
    let $popup = $('#cardlore_import_popup');
    if (!$popup.length) {
        $popup = $(buildImportPopupHtml()).appendTo('body');
        bindImportPopupEvents($popup);
    }
    importPending = [];
    renderImportPending();
    setImportPopupStatus('');
    $popup.show();
}

function buildImportPopupHtml() {
    return `
        <div id="cardlore_import_popup" class="cardlore_popup cardlore_import_popup" style="display:none;">
            <div class="cardlore_panel">
                <div class="cardlore_header">
                    <span><i class="fa-solid fa-file-import"></i>&nbsp;导入素材文件</span>
                    <span id="cardlore_import_close" class="cardlore_close fa-solid fa-xmark" title="关闭"></span>
                </div>
                <div class="cardlore_body">
                    <div class="cardlore_hint">
                        暂仅支持 .txt、.docx、.md 格式的文件。可拖入或点击选择（可多选），
                        点击【添加素材】后文件名将显示在输入框下方，并与输入框文本合并参与「解析预览」与「AI 适配」。
                    </div>
                    <div id="cardlore_import_drop" class="cardlore_import_drop" tabindex="0">
                        <div class="cardlore_import_drop_icon"><i class="fa-solid fa-cloud-arrow-up"></i></div>
                        <div class="cardlore_import_drop_text">将文件拖到此处，或点击选择文件</div>
                    </div>
                    <input type="file" id="cardlore_import_file" accept=".txt,.md,.docx" multiple style="display:none;">
                    <div id="cardlore_import_count" class="cardlore_import_count" style="display:none;"></div>
                    <div id="cardlore_import_pending" class="cardlore_import_pending" style="display:none;"></div>
                    <div id="cardlore_import_status" class="cardlore_import_status" style="display:none;"></div>
                    <div class="cardlore_import_actions">
                        <div id="cardlore_import_add" class="menu_button cardlore_import_add_btn"><i class="fa-solid fa-plus"></i>&nbsp;添加素材</div>
                        <div id="cardlore_import_clear" class="menu_button cardlore_btn_danger"><i class="fa-solid fa-trash-can"></i>&nbsp;清空素材</div>
                    </div>
                </div>
            </div>
        </div>`;
}

function bindImportPopupEvents($popup) {
    $('#cardlore_import_close', $popup).on('click', () => $popup.hide());
    $popup.on('click', function (e) {
        if (e.target === this) $popup.hide(); // 点击遮罩关闭（取消）
    });
    $(document).on('keydown.cardloreImport', (e) => {
        const $p = $('#cardlore_import_popup');
        if (e.key === 'Escape' && $p.is(':visible')) $p.hide();
    });

    const $drop = $('#cardlore_import_drop', $popup);
    const $file = $('#cardlore_import_file', $popup);

    // 点击选择（触屏设备无拖拽，此为唯一入口）
    $drop.on('click', () => $file.trigger('click'));
    $file.on('change', function () {
        addFilesToPending([...this.files]);
        this.value = '';
    });

    // 拖放（preventDefault/stopPropagation 避免触发 ST 全局拖放）
    $drop.on('dragover dragenter', (e) => {
        e.preventDefault();
        e.stopPropagation();
        $drop.addClass('cardlore_import_drop_over');
    });
    $drop.on('dragleave dragend', (e) => {
        e.preventDefault();
        e.stopPropagation();
        $drop.removeClass('cardlore_import_drop_over');
    });
    $drop.on('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        $drop.removeClass('cardlore_import_drop_over');
        addFilesToPending([...(e.originalEvent?.dataTransfer?.files || [])]);
    });

    // 待选列表内移除单项
    $('#cardlore_import_pending', $popup).on('click', '.cardlore_import_rm', function () {
        const i = Number($(this).attr('data-i'));
        if (!Number.isInteger(i) || i < 0 || i >= importPending.length) return;
        importPending.splice(i, 1);
        renderImportPending();
    });

    // 清空待选（红底白字）
    $('#cardlore_import_clear', $popup).on('click', () => {
        importPending = [];
        renderImportPending();
        setImportPopupStatus('');
    });

    // 读取并添加素材
    $('#cardlore_import_add', $popup).on('click', onImportAdd);
}

/** 把拖入/选中的文件加入待选列表（过滤扩展名、去重、数量上限） */
function addFilesToPending(files) {
    const unsupported = [];
    let added = 0;
    const quota = MAX_MATERIALS - materials.length - importPending.length;
    for (const f of files) {
        if (!f || typeof f.name !== 'string') continue;
        if (!isSupportedSourceFile(f)) {
            unsupported.push(f.name);
            continue;
        }
        if (f.size > MAX_SOURCE_FILE_SIZE) {
            unsupported.push(`${f.name}（过大）`);
            continue;
        }
        if (importPending.some(p => p.name === f.name && p.size === f.size)) continue;
        if (added >= quota) {
            unsupported.push(`${f.name}（超出 ${MAX_MATERIALS} 个上限）`);
            continue;
        }
        importPending.push(f);
        added++;
    }
    setImportPopupStatus(unsupported.length ? `已忽略：${unsupported.join('、')}` : '', 'error');
    if (added) renderImportPending();
}

/** 渲染待选文件列表 + 计数 */
function renderImportPending() {
    const $count = $('#cardlore_import_count');
    const $list = $('#cardlore_import_pending');
    if (!importPending.length) {
        $list.hide().empty();
        if (materials.length) {
            $count.text(`已添加 ${materials.length} 个素材（显示在输入框下方，可点 × 移除）`).show();
        } else {
            $count.hide().text('');
        }
        return;
    }
    $list.empty();
    importPending.forEach((f, i) => {
        const sizeText = f.size > 1024 * 1024
            ? `${(f.size / 1024 / 1024).toFixed(1)} MB`
            : `${Math.max(1, Math.round(f.size / 1024))} KB`;
        $(`<div class="cardlore_import_file"><i class="fa-solid fa-file-lines"></i>&nbsp;<span class="cardlore_import_file_name">${escapeHtml(f.name)}</span><span class="cardlore_import_file_size">${sizeText}</span><span class="cardlore_material_rm cardlore_import_rm" data-i="${i}" title="移除">×</span></div>`)
            .appendTo($list);
    });
    $list.show();
    $count.text(`待添加 ${importPending.length} 个 · 已添加 ${materials.length} 个（合计上限 ${MAX_MATERIALS}）`).show();
}

/** 弹窗内小状态（红=错误，琥珀=进行中/提示） */
function setImportPopupStatus(text, type = 'error') {
    const $s = $('#cardlore_import_status');
    if (!text) {
        $s.hide().attr('class', 'cardlore_import_status').text('');
        return;
    }
    $s.attr('class', `cardlore_import_status cardlore_import_status_${type}`).text(text).show();
}

/** 【添加素材】：读取待选文件 → 加入 materials → 关闭弹窗并刷新 chips */
async function onImportAdd() {
    const $popup = $('#cardlore_import_popup');
    if (!importPending.length) {
        setImportPopupStatus('请先拖入或选择文件。', 'error');
        return;
    }
    setImportPopupStatus('正在读取文件…', 'info');
    const results = [];
    const failed = [];
    for (const f of importPending) {
        try {
            results.push(await readSourceFile(f));
        } catch (err) {
            failed.push(String(err?.message || err));
        }
    }
    if (!results.length) {
        setImportPopupStatus(failed.join('；') || '读取失败，请重试。', 'error');
        return;
    }
    materials.push(...results);
    importPending = [];
    renderImportPending();
    reRenderMaterials();
    $popup.hide();
    const names = results.map(r => r.name).join('、');
    setStatus(failed.length
        ? `已添加 ${results.length} 个素材（${names}）；${failed.length} 个失败：${failed.join('；')}。`
        : `已添加 ${results.length} 个素材：${names}。`, 'info');
}

/** 渲染 AI 接口预设方案列表（首项「默认方案」动态展示 ST「API 连接」当前状态） */
function renderPresetsHtml() {
    const st = stConnectionInfo();
    return AI_PRESETS.map(p => {
        if (p.st) {
            const stInfo = st.ok
                ? `来源：ST「API 连接」· ${escapeHtml(st.label)}`
                : '来源：ST「API 连接」（未检测到模型，请先在 ST 里选好）';
            const stModel = st.ok ? `模型：${escapeHtml(st.model)}` : '模型：—';
            return `
        <div class="cardlore_ai_preset cardlore_ai_preset_st" data-preset="${escapeHtml(p.name)}">
            <div class="cardlore_ai_preset_info">
                <b>${escapeHtml(p.name)}</b><span class="cardlore_ai_preset_badge">推荐</span>
                <span class="cardlore_ai_preset_url">${stInfo}</span>
                <span class="cardlore_ai_preset_models">${stModel}</span>
                <span class="cardlore_ai_preset_note">${escapeHtml(p.note)}</span>
            </div>
            <div class="cardlore_ai_preset_use menu_button">启用</div>
        </div>`;
        }
        return `
        <div class="cardlore_ai_preset" data-preset="${escapeHtml(p.name)}">
            <div class="cardlore_ai_preset_info">
                <b>${escapeHtml(p.name)}</b>
                <span class="cardlore_ai_preset_url">${escapeHtml(p.url)}</span>
                <span class="cardlore_ai_preset_models">模型：${escapeHtml(p.models.join(' / '))}</span>
                <span class="cardlore_ai_preset_note">${escapeHtml(p.note)}</span>
            </div>
            <div class="cardlore_ai_preset_use menu_button">填入</div>
        </div>`;
    }).join('');
}

/**
 * 切换调用方式（'st' = 用 ST 当前连接；'custom' = 用自定义接口）并同步界面。
 * @param {'st'|'custom'} mode
 * @param {{save?: boolean, announce?: boolean}} [opts]
 */
function applyAiMode(mode, { save = true, announce = true } = {}) {
    const ai = extension_settings[MODULE_NAME].ai;
    ai.apiMode = mode === 'custom' ? 'custom' : 'st';
    const isSt = ai.apiMode === 'st';
    $('#cardlore_ai_mode_st').toggleClass('cardlore_ai_mode_active', isSt);
    $('#cardlore_ai_mode_custom').toggleClass('cardlore_ai_mode_active', !isSt);
    // ST 模式下地址/Key/模型不参与请求，置灰并禁用避免误解
    $('#cardlore_ai_url, #cardlore_ai_key, #cardlore_ai_model').prop('disabled', isSt);
    $('.cardlore_ai_custom_row').toggleClass('cardlore_ai_custom_off', isSt);
    $('#cardlore_ai_presets_body .cardlore_ai_preset').each(function () {
        const name = $(this).attr('data-preset');
        const preset = AI_PRESETS.find(p => p.name === name);
        $(this).toggleClass('cardlore_ai_preset_active', Boolean(preset?.st) === isSt);
    });
    renderStHint();
    if (save) saveSettingsDebounced();
    if (announce) {
        setStatus(isSt
            ? '已切换为「使用 ST 当前连接」：AI 适配直接借用 ST「API 连接」的模型与额度，无需填写地址与 Key。'
            : '已切换为「自定义接口」：请在下面填写接口地址、API Key 与模型后点「保存设置」。', 'info');
    }
}

/** 刷新「调用方式」下方的状态提示 + 折叠标题上的模式徽标 */
function renderStHint() {
    const ai = extension_settings[MODULE_NAME].ai;
    const $hint = $('#cardlore_ai_st_hint');
    if (ai.apiMode === 'custom') {
        $hint.attr('class', 'cardlore_ai_st_hint')
            .text('自定义接口模式：AI 适配会直接请求下面填写的 OpenAI 兼容地址，需要自己的 API Key。');
        $('#cardlore_ai_mode_badge').text('自定义接口');
        return;
    }
    const st = stConnectionInfo();
    $('#cardlore_ai_mode_badge').text(st.ok ? `${ST_PRESET_NAME} · ${st.model}` : ST_PRESET_NAME);
    if (!st.ok) {
        $hint.attr('class', 'cardlore_ai_st_hint cardlore_ai_st_hint_warn')
            .text('ST「API 连接」里没检测到模型：请先在 ST 顶部选好来源与模型，或改用「自定义接口」。');
        return;
    }
    $hint.attr('class', 'cardlore_ai_st_hint')
        .text(`免填 Key：将使用 ST「API 连接」的 ${st.label} · ${st.model}。`);
}

/** 清空当前解析预览（保留输入框文本，便于修改后重新解析） */
function onClearPreview() {
    lastResult = null;
    applyArmed = false;
    $('#cardlore_preview').html('');
    $('#cardlore_apply').text('应用：创建角色+世界书');
    setStatus('预览已清空，可修改文本后重新「解析预览」。', 'info');
}

/* ---------------- AI 适配 ---------------- */

/** 有效原始文本 = 输入框文本 + 已添加素材文本（素材按添加顺序，空行分隔，不加装饰分隔行） */
function combinedInputText() {
    const own = String($('#cardlore_input').val() || '');
    const parts = [];
    if (own.trim()) parts.push(own);
    for (const m of materials) parts.push(m.text);
    return parts.join('\n\n');
}

/* ---------------- 输入体量提示（常驻输入框下方） ---------------- */

/**
 * 刷新「这段素材一次适配装不装得下」的提示。
 * 只在超出软阈值时显示：正常大小的素材不该被一条提示占着版面。
 *
 * 超阈值时这里还挂「分块转换」的入口（一个普通链接，不是 `.menu_button` ——
 * 工具栏是按 5 个按钮硬编码 ≤640 布局的，红线 4）。为什么放在提示条里：
 * 用户看到"素材太大"的**同一屏**就应该能直接解决，而不是去找设置面板。
 * 链接上**不算段数**：算段数要把整份素材切一遍，而这个函数挂在每次按键的防抖上，
 * 几十万字的素材会白卡一下；真实段数在点击那一刻算、并且立刻告诉用户。
 */
function refreshBudgetHint() {
    const $el = $('#cardlore_budget');
    const text = combinedInputText();
    // 世界书补充的「这次会多送多少字目录」也要随输入变化（同一份文本只算一次）
    updateWbHint(text);
    if (!$el.length) return;
    const b = classifyInputBudget(text);
    if (b.level === 'ok') {
        $el.hide().html('');
        return;
    }
    const head = b.level === 'block' ? '素材过大，无法一次适配' : '素材偏大，可能被截断';
    const link = `<a id="cardlore_budget_chunk" class="cardlore_budget_link" href="javascript:void(0)" title="把素材按标题/段落切成 ≤${CHUNK_TARGET_CHARS} 字的段，逐段转换后用本地规则合并成同一张卡（可取消、已完成的段会保留）">→ 分块转换（自动分段，再合并成一张卡）</a>`;
    // 提示里给两件事：一段材料到底多大，以及两条出路（下面的链接是自动那条）。
    // 刻意不在这里报"建议分几段"：把它写进一行提示会和「分块转换」实际切的段数对不上
    // （手动分段的上限是 12000 字，而分块转换按 6000 字一段切以获得输出余量），
    // 同一行里出现两个段数只会让人怀疑哪个是真的 —— 真实段数在点击那一刻算好再说。
    $el.attr('class', `cardlore_budget cardlore_budget_${b.level}`)
        .html(`${escapeHtml(`${head}：${b.chars} 字（约 ${b.tokens} tokens）· 单次上限约 ${SOFT_INPUT_CHARS} 字`)}${link}`)
        .show();
}

/** 防抖版：几十万字时每次按键都数一遍没有必要（展开全屏编辑时尤其明显） */
let budgetHintTimer = null;
function scheduleBudgetHint() {
    clearTimeout(budgetHintTimer);
    budgetHintTimer = setTimeout(refreshBudgetHint, 250);
}

/* ---------------- AI 适配的超时与取消 ---------------- */

/**
 * 单次 AI 请求的超时上限。超时按「本次请求失败」处理（不是整轮失败），
 * 因此后面守卫该重试还能重试，只是不会无限期挂着。
 * 为什么必须有：AI 适配的耗时是几十秒量级，模型/网关挂住时原来的实现没有任何中断手段，
 * 界面会永久停在"正在整理文本…"，用户只能刷新页面。
 */
const AI_REQUEST_TIMEOUT_MS = 180000;

/** 当前这一轮 AI 适配的中断控制器（null = 没有可中断的任务） */
let aiAbort = null;

/**
 * 合成一个「父信号取消 **或** 超时」都会中断的信号。
 * 不用 `AbortSignal.any` / `AbortSignal.timeout`：两者都偏新，插件要能在旧一些的 ST 内嵌浏览器里跑。
 * 返回的 `done()` 必须调用，否则每次重试都会漏一个定时器和一个监听器。
 */
function linkedAbortSignal(parent, ms) {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(parent?.reason ?? new DOMException('aborted', 'AbortError'));
    if (parent?.aborted) onAbort();
    else parent?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(new DOMException('请求超时', 'TimeoutError')), ms);
    return {
        signal: ctrl.signal,
        done: () => { clearTimeout(timer); parent?.removeEventListener('abort', onAbort); },
    };
}

/** 中断/超时导致的失败：文案要和真失败区分开，否则用户以为插件坏了 */
function isAbortError(err) {
    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') return true;
    return /aborted|abort|请求超时|TimeoutError/i.test(String(err?.message ?? ''));
}

function describeAbortError(err, timeoutMs = AI_REQUEST_TIMEOUT_MS) {
    return err?.name === 'TimeoutError' || /请求超时/.test(String(err?.message ?? ''))
        ? `AI 请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒没有响应），已中止。可以重试，或换一个更快的模型；素材超过约 ${SOFT_INPUT_CHARS} 字时请先分段——大素材最容易超时。`
        : '已取消本次 AI 适配。';
}

/** 「AI 适配」按钮的双态渲染：进行中显示「取消」，空闲显示「AI 适配」。
 *  图标随之切换（机器人 → 禁止符）：文字换成"取消"却还挂着机器人图标会让人不知所云；
 *  配色**保持不变**（仍是琥珀色 `#f2c94c`），这样它在工具栏里始终是同一个按钮。 */
function renderAiButton() {
    const busy = Boolean(aiAbort);
    $('#cardlore_ai')
        .html(busy
            ? '<i class="fa-solid fa-ban"></i>&nbsp;取消'
            : '<i class="fa-solid fa-robot"></i>&nbsp;AI 适配')
        .attr('title', busy ? '中断正在进行的 AI 适配' : '把原始文本交给 AI 整理成本插件格式')
        .toggleClass('cardlore_ai_busy', busy);
}

/** 取消键的处理器：它现在就是「AI 适配」按钮本身 */
function onCancelBusy() {
    if (!aiAbort) {
        // 理论上点不到（不可中断时按钮是禁用的），留个兜底
        setStatus('当前阶段无法中断（世界书/角色卡正在写入 ST），请稍候。', 'warn');
        return;
    }
    // 立刻给反馈：请求真正中断前还有一小段收尾时间，这期间按钮不该再能点
    $('#cardlore_ai')
        .html('<i class="fa-solid fa-spinner fa-spin"></i>&nbsp;取消中…')
        .prop('disabled', true).addClass('disabled');
    setStatus('正在中断 AI 适配…', 'warn');
    aiAbort.abort(new DOMException('用户取消', 'AbortError'));
}

/**
 * 解析这次要用哪条通道与参数。`onAiConvert` 与「分块转换」共用一份判断，
 * 免得两条路径对"接口没配好"给出两种不同说法。
 * @returns {{ai: object, useSt: boolean, st: ?object}|null} null = 已经给用户写了原因
 */
function resolveAiTarget() {
    const ai = extension_settings[MODULE_NAME].ai;
    const useSt = ai.apiMode !== 'custom';
    if (useSt) {
        const st = stConnectionInfo();
        if (!st.ok) {
            setStatus('没读到 ST「API 连接」的模型：请先在 ST 顶部「API 连接」里选好来源与模型，或展开「AI 接口设置」切到「自定义接口」。', 'error');
            return null;
        }
        return { ai, useSt, st };
    }
    if (!ai.apiUrl) {
        setStatus('请先配置 AI 接口地址（展开「AI 接口设置」填写并保存）。', 'error');
        return null;
    }
    if (!ai.model) {
        setStatus('请先填写模型名称（如 gpt-5.4-nano）。', 'error');
        return null;
    }
    return { ai, useSt, st: null };
}

function onAiConvert() {
    const text = combinedInputText();
    if (!text.trim()) {
        setStatus('请先粘贴原始文本或添加素材文件，再点「AI 适配」。', 'warn');
        return;
    }

    // 体量闸门：先按字数判断这一次适配**有没有可能成功**，再谈配置。
    // 输出预算被写死 8192 tokens、提示词又要求原文逐字落位 ⇒ 超过约 1.2 万字的素材
    // 只会被截断，再乘 3 次重试 × 180 s 超时就是几分钟的"无响应"（用户实测把整本小说粘进来）。
    // 闸门仍然只拦"单次整卡转换"这一条路：超限时输入框下方的提示条里有「分块转换」入口。
    const budget = classifyInputBudget(text);
    if (budget.level === 'block') {
        setStatus(`${budget.message}（或点输入框下方的「分块转换」：自动分段、逐段转换，最后合并成一张卡）`, 'error');
        toastr.error(`素材 ${budget.chars} 字，超出单次上限：可分段后再适配，或点下方「分块转换」`, 'CardLore AI');
        return;
    }
    if (budget.level === 'warn' && !aiBudgetArmed) {
        aiBudgetArmed = true;
        setStatus(`${budget.message}（或点下方「分块转换」自动分段）如仍要继续，请再点一次「AI 适配」确认。`, 'warn');
        setTimeout(() => { aiBudgetArmed = false; }, 8000);
        return;
    }
    aiBudgetArmed = false;

    const target = resolveAiTarget();
    if (!target) return;
    const { ai, useSt, st } = target;

    (async () => {
        aiAbort = new AbortController();
        const signal = aiAbort.signal;
        // 进度可观测：界面只写"正在整理…"等于黑箱 —— 用户既不知道还要等多久，也分不清是卡死还是在跑。
        // 这里每秒刷一次状态栏：第几次尝试 / 是否在续写 / 已收多少字 / 已用多久。
        const startedAt = Date.now();
        const baseLabel = useSt
            ? `AI 正在整理文本（ST「API 连接」· ${st.model}）…（可点「取消」中断）`
            : 'AI 正在整理文本…（可点「取消」中断）';
        let progress = { attempt: 0, chars: 0, phase: 'attempt' };
        const renderProgress = () => {
            const sec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
            const bits = [];
            if (progress.attempt) bits.push(`第 ${progress.attempt}/${MAX_AI_ATTEMPTS} 次尝试`);
            if (progress.phase === 'continue') bits.push('正在续写');
            if (progress.chars) bits.push(`已收 ${progress.chars} 字`);
            bits.push(`已用 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`);
            setStatus(`${baseLabel}｜${bits.join(' · ')}`, 'info');
        };
        let progressTimer = null;
        try {
            setBusy(true, baseLabel);
            progressTimer = setInterval(renderProgress, 1000);
            renderProgress();
            const mergedCount = materials.length;
            const res = await aiConvert(text, ai, useSt, signal, info => {
                progress = { ...progress, ...info };
                renderProgress();
            });
            // 结构守卫没过 = 模型没在转换（跑偏/照素材模板作答/吐素材碎片）。
            // 这时**绝不能**写回输入框：输入框里的原文是用户手上唯一的一份素材，写回会把它覆盖掉，
            // 还会顺手清空素材文件列表（应用后无法复原），而写进去的东西本身不可用。保留原文，让用户直接重试。
            if (!res.guardPassed) {
                console.warn('[CardLore] 模型输出未通过结构守卫，已保留原始输入。模型输出 >>>', res.text);
                setStatus(`AI 适配失败：模型输出没有落在固定字段结构内（${res.text.length} 字），已保留你的原文与素材文件，可直接重试或换个模型。`, 'error');
                toastr.warning('输出结构不合格式，已保留你的原文（可直接重试或换模型）', 'CardLore AI');
                return;
            }
            $('#cardlore_input').val(res.text);
            refreshBudgetHint();
            // 素材内容已并入整理结果（写回输入框），清空素材列表防止再次合并造成重复
            if (mergedCount) {
                materials = [];
                reRenderMaterials();
            }
            const via = useSt ? `经由 ST「API 连接」· ${st.model}` : `自定义接口 · ${ai.model}`;
            const merge = mergedCount ? `；已并入 ${mergedCount} 个素材文件并清空素材列表` : '';
            // 守卫提示：让用户知道这次结果是"自动修正/续写"过的，还是可能仍不合格
            const notes = [];
            if (res.repaired) notes.push('首次输出跑偏，已自动修正重试');
            if (res.continued) notes.push('检测到截断，已自动续写');
            if (res.nameFixed) notes.push(`「名称」已按素材卡名校正为「${res.nameFixed.to}」`);
            if (res.nameWarning) notes.push(res.nameWarning);
            if (res.lowRetention) notes.push(`输出与素材文字重合度偏低（${(res.retention * 100).toFixed(0)}%），可能改写过多，请核对`);
            // 语气漂移只进这条提示（状态栏 + 解析预览上方），不拦、不重试
            if (res.tone?.note) notes.push(res.tone.note);
            const noteText = notes.length ? `（${notes.join('；')}）` : '';
            // 解析状态会紧接着覆盖状态栏，这里把「AI 适配」来源交给 onParse 一并显示，避免信息一闪而过
            lastAiNote = `AI 适配完成（${via}${merge}）${noteText}。`;
            setStatus(lastAiNote, res.lowRetention ? 'warn' : 'info');
            onParse();
        } catch (err) {
            // 取消 / 超时不是"失败"，别弹 toastr 吓人，也别给"换接口"的建议
            if (isAbortError(err)) {
                console.warn('[CardLore] AI convert interrupted', err);
                setStatus(describeAbortError(err), 'warn');
                return;
            }
            console.error('[CardLore] AI convert failed', err);
            const tip = useSt ? '' : '（若这个接口不可用，可在「AI 接口设置 → 调用方式」切到「使用 ST 当前连接」）';
            setStatus(`AI 适配失败：${err.message || err}${tip}`, 'error');
            toastr.error(String(err.message || err), 'CardLore AI');
        } finally {
            clearInterval(progressTimer);
            aiAbort = null;
            setBusy(false);
        }
    })();
}

/**
 * 调用 AI 整理文本（分层消息 + 输出守卫）。
 * 流程：① 分层消息请求（system=转换规则 / user=素材预扫描+素材数据+尾部锚定）
 *       ② 输出没落在固定字段结构内（把素材当指令执行、照素材模板作答、空输出）→ 追加修正层重试，最多 3 次
 *          （空输出用 EMPTY_OUTPUT_SUFFIX，其余用 REPAIR_SYSTEM_SUFFIX）
 *       ③ 结构对但内容几乎全是新编的（忠实度低于 MIN_RETENTION）→ 同样重试
 *       ④ 已经合格（结构守卫通过）且末尾像被 max_tokens 截断 → 追加一次续写；
 *          拼接后若不再是合格结果（acceptContinuation）就丢弃这次续写
 *       ⑤ 多次结果取「字段命中 → 素材保留率」更优的一份
 *       ⑥ 名称守卫：素材有显式卡名/作品名时，把被模型写成用户角色名的「名称」校正回来
 *       ⑦ 守卫仍没通过时**不写回输入框**（见 onAiConvert），原文与素材列表都保持原样
 *
 * `opts.chunk` 打开"单段模式"（分块转换的每一段）：消息里追加「你只负责第 k/N 段」，
 * 判定用更宽的 `isChunkOutput`（一段素材可能整段不涉及这个角色，输出天然只有条目）。
 * 忠实度守卫只在它**确实产出整卡**时才判 —— 只有条目时没有可比对的结构，硬判只会白重试。
 * @param {string} rawText 原始文本
 * @param {object} ai CardLore AI 设置
 * @param {boolean} useSt true = 通过 ST「API 连接」发送；false = 直连自定义 OpenAI 兼容接口
 * @param {AbortSignal?} signal 整轮中断信号（用户点「取消」）；单次请求的超时在两条通道里各自叠加
 * @param {(info: {attempt?: number, chars?: number, phase?: 'attempt'|'received'|'continue'}) => void} [onProgress]
 *        进度回调（只用于更新状态栏，不参与任何判断）
 * @param {{chunk?: {index: number, total: number, outline?: string}}} [opts]
 * @returns {Promise<{text: string, guardPassed: boolean, lowRetention: boolean, retention: number, repaired: boolean, continued: boolean, nameFixed: ?{from: string, to: string}, nameWarning: string}>}
 */
async function aiConvert(rawText, ai, useSt, signal = null, onProgress = () => { }, opts = {}) {
    const promptText = ai.prompt || DEFAULT_AI_PROMPT;
    const send = (msgs) => (useSt ? aiConvertViaSt(msgs, signal) : aiConvertDirect(msgs, ai, signal));
    // 可选开关都只作用于本次请求：精简卡面 = system 层追加条款；风格样例 = user 层一段语体参考；
    // chunk = user 层一段分段说明。它们都不改 `ai.prompt` 本体 —— 否则「重置默认提示词」会被污染。
    const msgOpts = { leanCard: Boolean(ai.leanCard), styleSample: ai.styleSample || '', chunk: opts.chunk || null };
    const chunked = Boolean(opts.chunk);
    const accept = chunked ? isChunkOutput : isConversionOutput;
    // 忠实度只在"输出确实是整卡结构"时判：只有条目的那段没有可比对的结构
    const faithful = (t) => ((!chunked || isConversionOutput(t)) ? isFaithfulConversion(rawText, t) : true);

    let text = '';
    let truncatedSignal = false;
    let repaired = false;
    let continued = false;

    // 守卫一/三：结构不对或忠实度太低就重试。
    // 上一次是空输出（推理模型把 token 预算全用在思考上）时用专门的修正层，其余情况用"跑偏"修正层。
    for (let attempt = 1; attempt <= MAX_AI_ATTEMPTS; attempt++) {
        const sys = attempt === 1
            ? promptText
            : `${promptText}\n\n${text.trim() ? REPAIR_SYSTEM_SUFFIX : EMPTY_OUTPUT_SUFFIX}`;
        onProgress({ phase: 'attempt', attempt });
        const res = await send(buildAiMessages(sys, rawText, msgOpts));
        onProgress({ phase: 'received', attempt, chars: res.content.length });
        if (res.content.trim()) {
            const before = text;
            text = pickBetterOutput(text, res.content, rawText);
            if (text !== before || !before.trim()) truncatedSignal = Boolean(res.truncated);
        }
        const ok = accept(text) && faithful(text);
        if (ok) {
            repaired = attempt > 1;
            break;
        }
        if (attempt < MAX_AI_ATTEMPTS) {
            const why = !accept(text)
                ? `结构不合格式（${text.length} 字）`
                : `与素材重合度过低（${(retentionRatio(rawText, text) * 100).toFixed(0)}% < ${MIN_RETENTION * 100}%）`;
            console.warn(`[CardLore] 第 ${attempt} 次输出${why}，追加修正层重试`);
        }
    }

    // 守卫二：末尾被截断 → 续写一次并拼接
    // 只在"已经是一份合格转换结果"时续写：结构本来就不对时再接一段，只会把素材碎片越粘越多。
    // 拼接本身还要过 acceptContinuation（续写内容会把结构写坏就丢弃）。
    // 注意：只有条目的单段输出过不了 acceptContinuation 的整卡检查 ⇒ 这种段不会续写
    // （它的输出本来就比换算后的预算短，真被截断时下一段会重新带上它，见 README 的分块限制）。
    if (accept(text) && (looksTruncated(text) || truncatedSignal)) {
        console.warn('[CardLore] AI 输出疑似被截断，尝试续写');
        onProgress({ phase: 'continue' });
        try {
            const msgs = [
                ...buildAiMessages(promptText, rawText, msgOpts),
                { role: 'assistant', content: text },
                { role: 'user', content: CONTINUE_INSTRUCTION },
            ];
            const tailRes = await send(msgs);
            const merged = acceptContinuation(text, tailRes.content);
            if (merged !== text) {
                text = merged;
                continued = true;
            }
        } catch (err) {
            console.warn('[CardLore] 续写失败，沿用已输出内容', err);
        }
    }

    // 守卫四：名称归属 —— 素材里有显式卡名/作品名时，把输出「名称」校正成它
    // （模型的典型错误：把被"你"指代的用户角色当成卡名，或写成"用户名（《作品名》）"）
    let nameFixed = null;
    let nameWarning = '';
    const nameFix = fixOutputName(text, rawText);
    if (nameFix.changed) {
        console.warn(`[CardLore] 「名称」不符合素材卡名，已由「${nameFix.before}」校正为「${nameFix.expected}」`);
        text = nameFix.text;
        nameFixed = { from: nameFix.before, to: nameFix.expected };
    } else if (nameFix.weakOnly) {
        console.warn(`[CardLore] 素材里出现过作品名「${nameFix.expected}」，但「名称」写成了「${nameFix.before}」`);
        nameWarning = `素材里出现过作品名「${nameFix.expected}」，但「名称」写成了「${nameFix.before}」，请核对`;
    }

    // 两次守卫都没救回来：空输出通常意味着推理把 max_tokens 预算吃完了
    if (!text.trim()) {
        throw new Error('AI 没有返回任何正文：请再点一次「AI 适配」（推理模型偶尔把输出预算全用在思考上），或确认自定义接口兼容 OpenAI chat/completions、换用非推理模型');
    }

    const retention = retentionRatio(rawText, text);
    return {
        text,
        guardPassed: accept(text),
        retention,
        lowRetention: retention < MIN_RETENTION && (!chunked || isConversionOutput(text)),
        // 语气漂移：**只提示**（进状态栏的 notes），不参与重试、不进 collectErrors（红线 17）
        tone: toneDriftReport(rawText, text),
        repaired,
        continued,
        nameFixed,
        nameWarning,
    };
}

/* ---------------- 分块转换：长素材 → 一整张卡 ---------------- */

/**
 * 为什么需要这条管线：整卡转换的输出与输入近似 1:1，而输出预算被 ST 写死 8192 tokens
 * ⇒ 超过约 1.2 万字的素材注定被截断（`src/budget.js` 里有完整推导）。之前只有「世界书补充」
 * 能处理大素材，但它的产物是**世界书条目**，不是角色卡。想"把长设定集转成一整张卡"的人没有路。
 * 这条路 = 按结构切段 → 每段用同一个转换提示词跑 → 本地合并回一份插件格式文本，
 * 于是下游（解析预览 / 应用 / 导出）一个字都不用改。
 */

/** 断点缓存：同一份素材（且提示词/开关/模型都没变）再点一次，会跳过已经完成的段 */
let chunkRun = { key: '', done: new Map() };
/** 段数较多时的二次确认（与「AI 适配」的体量确认同一个模式，不引入 confirm 弹窗） */
let chunkArmed = 0;

/**
 * 断点缓存的键：素材 + 一切会影响模型输出的设置。
 * 少任何一项都会出现"改了提示词/勾了精简卡面，结果还在复用上一轮的段"这种鬼现象。
 * 用首尾 48 字而不是算哈希：用户在输入框里编辑时长度或首尾必然有一个变，成本却是 O(1)。
 * @param {string} text 素材全文
 * @param {object} ai CardLore AI 设置
 * @returns {string}
 */
function chunkCacheKey(text, ai) {
    const prompt = String(ai.prompt || DEFAULT_AI_PROMPT);
    const style = String(ai.styleSample || '');
    return [
        text.length, text.slice(0, 48), text.slice(-48),
        prompt.length, prompt.slice(0, 32), style.length, style.slice(0, 24),
        ai.leanCard ? '1' : '0', ai.apiMode || '', ai.model || '',
    ].join('\u0001');
}

/**
 * 「分块转换」入口（输入框下方提示条里的链接）。
 * 这一段只做"该不该跑 / 要不要再确认一次"，真正的执行在 runChunkedConvert。
 */
function onAiChunked() {
    if (uiBusy) return;
    const text = combinedInputText();
    if (!text.trim()) {
        setStatus('请先粘贴原始文本或添加素材文件，再点「分块转换」。', 'warn');
        return;
    }
    const plan = splitIntoChunks(text);
    if (plan.structured) {
        setStatus('素材看起来已经是插件格式（含【角色卡】/【世界书】/「条目：」）：直接用「解析预览」或「AI 适配」即可 —— 分块会把区块头与条目头切散。', 'warn');
        return;
    }
    if (!plan.chunks.length) {
        setStatus('素材是空的。', 'warn');
        return;
    }
    if (plan.total < 2) {
        setStatus(`素材 ${text.length} 字，一段就装得下，不需要分块：已改用普通「AI 适配」。`, 'info');
        onAiConvert();
        return;
    }
    if (plan.total > MAX_CHUNKS) {
        setStatus(`需要切成 ${plan.total} 段，超过上限 ${MAX_CHUNKS} 段：这么大的素材请用「世界书补充」按章节分段抽取（它的输出是条目，体量与素材长度无关）。`, 'error');
        return;
    }
    const target = resolveAiTarget();
    if (!target) return;
    const key = chunkCacheKey(text, target.ai);
    const resume = chunkRun.key === key ? chunkRun.done.size : 0;
    // 6 段以上意味着至少 6 次请求、可能十几分钟：明确说清代价并要一次确认
    if (plan.total >= 6 && chunkArmed !== plan.total) {
        chunkArmed = plan.total;
        setStatus(`「分块转换」要发 ${plan.total} 次请求（每段 ≤${CHUNK_TARGET_CHARS} 字；单段最多 ${MAX_AI_ATTEMPTS} 次尝试、每次最多 ${Math.round(AI_REQUEST_TIMEOUT_MS / 1000)} 秒）。中途可点「取消」，已完成的段会保留${resume ? `（其中 ${resume} 段已完成）` : ''}。再点一次确认开始。`, 'warn');
        setTimeout(() => { if (chunkArmed === plan.total) chunkArmed = 0; }, 10000);
        return;
    }
    chunkArmed = 0;
    runChunkedConvert(text, plan, target);
}

/**
 * 逐段转换 → 合并 → 写回输入框。
 *
 * 三条行为红线：
 *  1) **失败/取消都不动输入框**：输入框里那份素材是用户唯一的一份（与单次适配同一个原则），
 *     已经完成的段留在断点缓存里，再点一次从断点继续。
 *  2) 段级失败要说清是**第几段**：只说"失败"的话，用户在 20 分钟的实验后无从下手。
 *  3) 合并结果仍要过名称守卫与解析预览（保真自检、字段校验都在那边）。
 * @param {string} text 素材全文
 * @param {{chunks: object[], total: number, outline: string}} plan src/chunker.js 的切块结果
 * @param {{ai: object, useSt: boolean, st: ?object}} target resolveAiTarget() 的结果
 */
function runChunkedConvert(text, plan, { ai, useSt, st }) {
    (async () => {
        aiAbort = new AbortController();
        const signal = aiAbort.signal;
        const key = chunkCacheKey(text, ai);
        if (chunkRun.key !== key) chunkRun = { key, done: new Map() };
        const done = chunkRun.done;
        const firstUndone = () => (plan.chunks.find(c => !done.has(c.index))?.index ?? plan.total);
        const startedAt = Date.now();
        const baseLabel = useSt
            ? `分块转换（ST「API 连接」· ${st.model}）…（可点「取消」中断）`
            : '分块转换…（可点「取消」中断）';
        let progress = { chunk: firstUndone(), attempt: 0, chars: 0, phase: 'chunk' };
        const renderProgress = () => {
            const sec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
            const bits = [`第 ${progress.chunk}/${plan.total} 段`];
            if (done.size) bits.push(`已完成 ${done.size} 段`);
            if (progress.attempt) bits.push(`第 ${progress.attempt}/${MAX_AI_ATTEMPTS} 次尝试`);
            if (progress.phase === 'continue') bits.push('正在续写');
            if (progress.chars) bits.push(`本段已收 ${progress.chars} 字`);
            bits.push(`已用 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`);
            setStatus(`${baseLabel}｜${bits.join(' · ')}`, 'info');
        };
        let progressTimer = null;
        try {
            setBusy(true, baseLabel);
            progressTimer = setInterval(renderProgress, 1000);
            renderProgress();
            for (const chunk of plan.chunks) {
                if (done.has(chunk.index)) continue;
                progress = { chunk: chunk.index, attempt: 0, chars: 0, phase: 'chunk' };
                renderProgress();
                const res = await aiConvert(chunk.text, ai, useSt, signal, info => {
                    progress = { ...progress, ...info, chunk: chunk.index };
                    renderProgress();
                }, { chunk: { index: chunk.index, total: plan.total, outline: plan.outline } });
                if (!res.guardPassed) {
                    console.warn(`[CardLore] 第 ${chunk.index}/${plan.total} 段的输出未通过结构守卫 >>>`, res.text);
                    const err = new Error(`第 ${chunk.index}/${plan.total} 段的结果没有落在固定字段结构内（${res.text.length} 字）`);
                    err.chunkFailure = { index: chunk.index };
                    throw err;
                }
                done.set(chunk.index, res.text);
            }

            const parts = [...done.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([index, t]) => ({ index, ast: parse(t) }));
            // 名称归属用**整份素材**的标题（每段各自的预扫描会给出彼此不同的猜测）
            const title = extractMaterialTitle(text);
            const merged = mergeChunkAsts(parts, { title: title.strong ? title.name : '' });
            if (!merged.text.trim()) throw new Error('合并后是空的：各段都没有产出可用内容');
            const fix = fixOutputName(merged.text, text);
            const finalText = fix.changed ? fix.text : merged.text;

            $('#cardlore_input').val(finalText);
            refreshBudgetHint();
            const mergedCount = materials.length;
            if (mergedCount) { materials = []; reRenderMaterials(); }

            const notes = [...merged.notes];
            if (merged.nameSource) notes.push(`「名称」来源：${merged.nameSource}`);
            if (fix.changed) notes.push(`「名称」已按素材卡名校正为「${fix.expected}」`);
            else if (fix.weakOnly) notes.push(`素材里出现过作品名「${fix.expected}」，但「名称」写成了「${fix.before}」，请核对`);
            const tone = toneDriftReport(text, finalText);
            if (tone?.note) notes.push(tone.note);
            const via = useSt ? `经由 ST「API 连接」· ${st.model}` : `自定义接口 · ${ai.model}`;
            const mergeInfo = mergedCount ? `，已并入 ${mergedCount} 个素材文件并清空素材列表` : '';
            lastAiNote = `分块转换完成（${via}；${text.length} 字 → ${plan.total} 段 → ${merged.stats.entries} 条世界书条目${mergeInfo}）${notes.length ? `（${notes.join('；')}）` : ''}。`;
            setStatus(lastAiNote, 'info');
            chunkRun = { key: '', done: new Map() };   // 成功了就不需要断点
            onParse();
        } catch (err) {
            if (isAbortError(err)) {
                console.warn('[CardLore] 分块转换被中断', err);
                setStatus(`已取消分块转换${done.size ? `：已完成 ${done.size}/${plan.total} 段并保留，再点「分块转换」会从第 ${firstUndone()} 段继续` : '，没有产生任何结果'}。`, 'warn');
                return;
            }
            const idx = err?.chunkFailure?.index;
            if (idx) {
                setStatus(`分块转换在第 ${idx}/${plan.total} 段失败：${err.message}${done.size ? `。前 ${done.size} 段已完成并保留，再点「分块转换」会从第 ${firstUndone()} 段继续` : ''}。`, 'error');
                toastr.error(`第 ${idx}/${plan.total} 段输出结构不合格式`, 'CardLore AI');
                return;
            }
            console.error('[CardLore] chunked convert failed', err);
            const tip = useSt ? '' : '（若这个接口不可用，可在「AI 接口设置 → 调用方式」切到「使用 ST 当前连接」）';
            setStatus(`分块转换失败：${err.message || err}${tip}`, 'error');
            toastr.error(String(err.message || err), 'CardLore AI');
        } finally {
            clearInterval(progressTimer);
            aiAbort = null;
            setBusy(false);
        }
    })();
}

/**
 * 走 ST 内置请求服务（ChatCompletionService → /api/backends/chat-completions/generate），
 * 直接复用 ST「API 连接」的来源、模型、额度与已保存的 Key，用户无需在插件里再填任何凭据。
 * @param {{role: string, content: string}[]} messages 分层消息
 */
async function aiConvertViaSt(messages, signal = null) {
    const st = stConnectionInfo();
    if (!st.ok) throw new Error('ST「API 连接」里没有可用的模型，请先设置');

    const service = getContext()?.ChatCompletionService;
    if (!service?.processRequest) {
        throw new Error('当前 ST 版本不支持内置请求服务，请在「AI 接口设置」里改用「自定义接口」');
    }

    const s = oai_settings || {};
    const payload = {
        stream: false,
        messages,
        model: st.model,
        chat_completion_source: st.source,
        max_tokens: ST_MAX_OUTPUT_TOKENS,
        temperature: 0.3,
        use_sysprompt: true,
        // 与 ST 主连接一致的路由参数（未设置的值会被 ST 的 createRequestData 剔除）
        custom_url: s.custom_url,
        reverse_proxy: s.reverse_proxy,
        proxy_password: s.proxy_password,
        zai_endpoint: s.zai_endpoint,
        siliconflow_endpoint: s.siliconflow_endpoint,
        minimax_endpoint: s.minimax_endpoint,
        vertexai_region: s.vertexai_region,
        azure_base_url: s.azure_base_url,
        azure_deployment_name: s.azure_deployment_name,
        azure_api_version: s.azure_api_version,
        workers_ai_account_id: s.workers_ai_account_id,
        openrouter_providers: s.openrouter_providers,
        openrouter_quantizations: s.openrouter_quantizations,
        openrouter_allow_fallbacks: s.openrouter_allow_fallbacks,
    };

    const result = await (async () => {
        const linked = linkedAbortSignal(signal, AI_REQUEST_TIMEOUT_MS);
        try {
            // 第 4 个参数就是 AbortSignal（custom-request.js: ChatCompletionService.processRequest(data, options, extractData, signal)），
            // 一路透传到 sendOpenAIRequest 的 fetch —— 所以这里的取消是**真的**掐断请求，不是只停止等待
            return await service.processRequest(payload, {}, true, linked.signal);
        } finally {
            linked.done();
        }
    })();
    const content = typeof result === 'string' ? result : result?.content;
    // 空内容不再直接抛错：交给 aiConvert 的守卫触发一次修复重试（推理模型偶尔把预算全用在思维链上）
    if (typeof content !== 'string' || !content.trim()) {
        console.warn('[CardLore] ST「API 连接」返回空内容，交由守卫重试');
        return { content: '', truncated: true };
    }
    // ST 的 extractData 只回传 content/reasoning，拿不到 finish_reason；
    // 截断由 aiConvert 的 looksTruncated 守卫兜底。
    return { content: stripCodeFence(content.trim()), truncated: false };
}

/**
 * 直连用户填写的 OpenAI 兼容接口（chat/completions）
 * @param {{role: string, content: string}[]} messages 分层消息
 * @param {object} ai CardLore AI 设置
 * @param {AbortSignal?} signal 整轮中断信号（用户点「取消」）
 */
async function aiConvertDirect(messages, ai, signal = null) {
    const url = normalizeChatUrl(ai.apiUrl);
    const headers = { 'Content-Type': 'application/json' };
    if (ai.apiKey) headers['Authorization'] = `Bearer ${ai.apiKey}`;

    const linked = linkedAbortSignal(signal, AI_REQUEST_TIMEOUT_MS);
    let response;
    try {
        response = await fetch(url, {
            method: 'POST',
            headers,
            signal: linked.signal,
            body: JSON.stringify({
                model: ai.model,
                messages,
                temperature: 0.3,
            }),
        });
    } finally {
        linked.done();
    }

    if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status} ${errText.slice(0, 300)}`);
    }

    const data = await response.json();
    let content = data?.choices?.[0]?.message?.content;
    const truncated = data?.choices?.[0]?.finish_reason === 'length';
    if (typeof content !== 'string' || !content.trim()) {
        // 空内容同样交给守卫重试，而不是直接失败
        console.warn('[CardLore] 自定义接口返回空内容，交由守卫重试');
        return { content: '', truncated: true };
    }
    return { content: stripCodeFence(content.trim()), truncated };
}

/** 归一化 OpenAI 兼容接口地址：自动补 /chat/completions */
function normalizeChatUrl(base) {
    let url = String(base || '').trim().replace(/\/+$/, '');
    if (!url) return '';
    if (!/\/chat\/completions$/i.test(url)) url += '/chat/completions';
    return url;
}

function saveAiSettings() {
    const settings = extension_settings[MODULE_NAME];
    settings.ai.apiMode = $('#cardlore_ai_mode_custom').hasClass('cardlore_ai_mode_active') ? 'custom' : 'st';
    settings.ai.apiUrl = String($('#cardlore_ai_url').val() || '').trim();
    settings.ai.apiKey = String($('#cardlore_ai_key').val() || '').trim();
    settings.ai.model = String($('#cardlore_ai_model').val() || '').trim();
    settings.ai.prompt = String($('#cardlore_ai_prompt').val() || '');
    settings.ai.leanCard = $('#cardlore_ai_lean').prop('checked');
    settings.ai.styleSample = String($('#cardlore_ai_style').val() || '');
    // 恢复回来的副本一旦被保存进 prompt，副本本身就没用了（再点一次「恢复」只会把之后的修改冲掉）
    const consumed = consumeRestoredPrompt(settings.ai);
    renderRestorePromptButton();
    saveSettingsDebounced();
    const st = stConnectionInfo();
    const extras = [];
    if (consumed) extras.push('「恢复上次的提示词」的副本已随本次保存归档');
    if (settings.ai.leanCard) extras.push('「精简卡面」已开启');
    // 风格样例是逐次发送的额外内容：说清它每次都占输入 token，别让人以为存一次只算一次
    if (settings.ai.styleSample.trim()) extras.push(`风格样例 ${settings.ai.styleSample.length} 字会随每次「AI 适配」一起发送`);
    const extra = extras.length ? `（${extras.join('；')}）` : '';
    setStatus(settings.ai.apiMode === 'st'
        ? `AI 设置已保存（调用方式：使用 ST 当前连接${st.ok ? ` · ${st.label} · ${st.model}` : ''}）。${extra}`
        : `AI 设置已保存（调用方式：自定义接口）。${extra}`, 'info');
}

function resetAiPrompt() {
    $('#cardlore_ai_prompt').val(DEFAULT_AI_PROMPT);
    extension_settings[MODULE_NAME].ai.promptVersion = DEFAULT_AI_PROMPT_VERSION;
    setStatus('提示词已重置为默认，点击「保存设置」生效。', 'info');
}

/**
 * 「恢复上次的提示词」按钮状态。**不可点时保留按钮、只置灰，不隐藏** ——
 * 隐藏等于"用户永远不知道有这个救生圈"，而被顶掉提示词的人恰恰是最需要它的那批人。
 */
function renderRestorePromptButton() {
    const pending = restorablePrompt(extension_settings[MODULE_NAME].ai);
    $('#cardlore_ai_restore')
        .toggleClass('disabled', !pending)
        .attr('title', pending
            ? `把上次被默认提示词升级顶掉的那份自定义提示词（${pending.length} 字）填回上面的输入框`
            : '没有可恢复的提示词：只有「升级默认提示词」顶掉过你的自定义提示词时才会留副本');
}

/**
 * 把被顶掉的自定义提示词填回输入框（只是填回来，仍要点「保存设置」才生效）。
 * 与「重置默认提示词」相反：那个是换成默认值、且**找不回**自定义文本，这个才是找回路。
 */
function restoreAiPrompt() {
    const pending = restorablePrompt(extension_settings[MODULE_NAME].ai);
    if (!pending) {
        setStatus('没有可恢复的提示词（只有被默认提示词升级顶掉过的自定义提示词才会留副本）。', 'warn');
        return;
    }
    $('#cardlore_ai_prompt').val(pending);
    setStatus(`已把上次被覆盖的自定义提示词（${pending.length} 字）填回输入框，点「保存设置」生效。`, 'info');
}

/** 当前角色列表（宿主 1.18.0：`getContext().characters`；加载完成前可能是 undefined） */
function currentCharacters() {
    try {
        const chars = getContext()?.characters;
        return Array.isArray(chars) ? chars : [];
    } catch {
        return [];
    }
}

/** 对照当前列表，找出上一次创建、且仍然存在的东西（纯函数见 src/residue.js） */
function currentResidue() {
    const settings = extension_settings[MODULE_NAME];
    return findResidue(settings.lastCreated, {
        characters: currentCharacters(),
        worldNames: Array.isArray(world_names) ? world_names : [],
    });
}

/**
 * 刷新「上一版还在」提示条并返回这次的判定结果。
 * 只提示、不拦：不参与 collectErrors，也不禁用任何按钮 —— 删不删是用户的事。
 *
 * 显示策略（为什么不是"有残留就一直显示"）：
 *   - **动手那一刻永远显示**（`force`）：这才是"再点一次会多一份"真正起作用的时间点；
 *   - 平面常驻**只限本次会话里真的建出了第二份**（`residueDupThisSession`）。否则每个建过
 *     一张卡的用户，从此每次打开弹窗都顶着一行黄字 —— 那种"永远亮着的警告"实际效果是
 *     教会用户忽略警告。它也不需要持久化：结论只对"刚重复创建过"的当下有意义。
 * @param {string} [createHint] 紧随其后的那句话随操作不同（「应用」/「新建并写入」）
 * @param {{force?: boolean}} [opts] force = 正在动手，必须显示
 */
function refreshResidueNote(createHint, { force = false } = {}) {
    const residue = currentResidue();
    const note = residueNote(residue, createHint);
    const $bar = $('#cardlore_residue');
    if (!note) {
        residueDupThisSession = false;      // 东西都删干净了，本次会话的"已重复"也就作废了
        $bar.hide().text('');
        return residue;
    }
    if (!force && !residueDupThisSession) { $bar.hide().text(''); return residue; }
    $bar.text(note).show();
    return residue;
}

/**
 * 记下这一次创建的东西（下次动手前用来提醒"上一版还在"）；只记不删。
 * @param {{charName?: string, avatar?: string, bookName?: string, duplicate?: boolean}} info
 *        duplicate = 这次创建时上一版还在（即列表里已经有两份了）
 */
function rememberCreated({ charName, avatar, bookName, duplicate = false }) {
    const settings = extension_settings[MODULE_NAME];
    const next = makeLastCreated({ charName, avatar, bookName });
    if (!next) return;
    settings.lastCreated = next;
    if (duplicate) residueDupThisSession = true;
    saveSettingsDebounced();
}

function setStatus(text, type = 'info') {
    $('#cardlore_status')
        .attr('class', `cardlore_status cardlore_status_${type}`)
        .html(escapeHtml(text));
}

/** 弹窗是否处于忙碌（写盘/AI 调用）状态：世界书补充的输入框禁用状态由它 + 模式共同决定 */
let uiBusy = false;

function setBusy(busy, text) {
    const cancellable = Boolean(busy) && Boolean(aiAbort);
    uiBusy = Boolean(busy);
    $('#cardlore_parse, #cardlore_apply, #cardlore_export, #cardlore_clear, #cardlore_expand, #cardlore_expand_parse, #cardlore_expand_close, #cardlore_import_material, #cardlore_import_add, #cardlore_import_clear, #cardlore_wb_run, #cardlore_wb_apply, #cardlore_wb_clear, #cardlore_wb_refresh, #cardlore_wb_select, #cardlore_wb_dedupe, #cardlore_wb_merge, #cardlore_wb_newname, #cardlore_budget_chunk').prop('disabled', busy).toggleClass('disabled', busy);
    // 「AI 适配」在**可中断**时必须保持可点 —— 它就是取消键；不可中断的阶段（写盘）照旧禁用。
    // 点了没用的按钮比没有按钮更糟，所以两种状态分得很清楚。
    $('#cardlore_ai').prop('disabled', busy && !cancellable).toggleClass('disabled', busy && !cancellable);
    renderAiButton();
    // 上面那行会把所有控件一视同仁地放开；「新建世界书」模式下有些控件是**被模式**禁用的
    // （去重开关、目录预览与新书无关），忙态结束后必须按模式复位，否则会冒出一个能点但无意义的开关
    syncWbNewMode();
    if (text) setStatus(text, 'info');
}

/* ---------------- 世界书补充（抽取模式） ---------------- */

/**
 * 为什么这条路径和「AI 适配」分开：整卡转换的输出与输入近似 1:1，被 8192 token 输出预算卡死；
 * 抽取只产出"若干条目"，输出体量与素材长度解耦，于是大素材有了真正可行的通道。
 * 同时它完全不新建角色卡 —— 大卡的正确形态是「卡面只放核心 + 世界书装细节」。
 */
/** 「目标世界书」下拉里的特殊值：新建一本独立世界书（不绑定角色卡） */
const WB_NEW_BOOK = '__new__';

let wbTarget = '';
/** 目标书快照：{ bookName, entries, fingerprint, count } */
let wbSnapshot = null;
/** 最近一次抽取结果：{ items, material, ref, via, repaired, notes, warnings, newBook } */
let wbResult = null;

/** 当前是不是「新建世界书」模式（每次都读下拉框：用户随时会改） */
function wbIsNew() {
    return String($('#cardlore_wb_select').val() || '') === WB_NEW_BOOK;
}

/**
 * 「新建世界书」模式的界面差异。
 *  - 显示新书名字输入框（已有书模式隐藏）
 *  - 去重开关**禁用但不清空**：新书里没有旧条目可参考，勾了也不会有内容发出去；用户切回已有书时偏好还在
 *  - 目录预览链接隐藏（同理：没有目录可看）
 *  - 写入按钮改文案：这里不是"更新已有书"，而是"新建一本"
 *
 * 为什么放在 setBusy 里一起调：setBusy 会把一堆控件一视同仁地 `disabled=busy`，
 * 忙态结束后"去重开关"会被错误地放开，于是新书模式下冒出一个能点但没有任何作用的开关。
 */
function syncWbNewMode() {
    const isNew = wbIsNew();
    $('#cardlore_wb_newname_row').toggle(isNew);
    $('#cardlore_wb_newname').prop('disabled', uiBusy);
    $('#cardlore_wb_dedupe')
        .prop('disabled', isNew || uiBusy)
        .closest('label').toggleClass('disabled', isNew);
    $('#cardlore_wb_digest').toggle(!isNew);
    if (isNew) $('#cardlore_wb_digest_box').hide();
    const label = isNew ? '新建并写入' : '应用到世界书';
    const $apply = $('#cardlore_wb_apply');
    if ($apply.length && $apply.text().trim() !== label) {
        $apply.html(`<i class="fa-solid fa-file-import"></i>&nbsp;${label}`);
    }
}

/** 读世界书列表并回填下拉框（世界书可能刚被新建/删除，每次打开弹窗都刷） */
async function refreshWorldbookSelect({ reload = false } = {}) {
    const $sel = $('#cardlore_wb_select');
    if (!$sel.length) return;
    let names = Array.isArray(world_names) ? world_names.slice() : [];
    if (reload || !names.length) {
        try {
            await updateWorldInfoList();
        } catch (err) {
            console.warn('[CardLore] 刷新世界书列表失败', err);
        }
        names = Array.isArray(world_names) ? world_names.slice() : [];
    }
    const previous = wbTarget || String($sel.val() || '');
    // 用 jQuery 建 option：世界书名是用户输入，直接拼 HTML 会被引号/尖括号破坏结构
    $sel.empty().append($('<option>').val('').text('（不指定 · 只生成条目预览，不写入）'));
    $sel.append($('<option>').val(WB_NEW_BOOK).text('＋ 新建世界书（不绑定角色卡）'));
    for (const name of names) $sel.append($('<option>').val(name).text(name));
    if (previous === WB_NEW_BOOK) $sel.val(WB_NEW_BOOK);
    else if (previous && names.includes(previous)) $sel.val(previous);
    else { wbTarget = ''; wbSnapshot = null; }
    await wbLoadTarget();
}

/** 选中目标书 → 读条目、算常驻告警、刷新目录与开销提示 */
async function wbLoadTarget() {
    const name = String($('#cardlore_wb_select').val() || '');
    const isNew = name === WB_NEW_BOOK;
    wbTarget = isNew ? '' : name;
    wbSnapshot = null;
    wbResult = null;
    $('#cardlore_wb_preview').empty();
    $('#cardlore_wb_constant').hide().text('');
    $('#cardlore_wb_book').text('');
    syncWbNewMode();

    if (isNew) {
        // 新书还没有条目：不读盘、不预先算常驻（等抽取完按条目预告），但要讲清这一步会做什么
        $('#cardlore_wb_book').text('新建模式：生成条目后点「新建并写入」，只建世界书，不创建角色卡，也不绑定任何角色。');
        updateWbHint();
        if (!$('#cardlore_wb_newname').val().trim()) $('#cardlore_wb_newname').trigger('focus');
        return;
    }
    if (!name) { updateWbHint(); return; }

    let data = null;
    try {
        data = await loadWorldInfo(name);
    } catch (err) {
        console.warn('[CardLore] 读取世界书失败', err);
    }
    if (!data || !data.entries) {
        $('#cardlore_wb_book').text(`读不到「${name}」的条目：这本书可能刚被删除或重命名，点「刷新」重试。`);
        updateWbHint();
        return;
    }

    const list = entriesOf(data.entries);
    wbSnapshot = {
        bookName: name,
        entries: data.entries,
        fingerprint: fingerprintWorldbook(data.entries),
        count: list.length,
    };
    $('#cardlore_wb_book').text(`现有 ${list.length} 条条目${list.length ? '' : '（空书，可以直接补充）'}`);

    // 常驻条目成本：只提示，绝不拦截（有用户就是不在乎这些 token）
    const warn = constantCostWarning(list);
    if (warn) {
        console.warn('[CardLore] ' + warn);
        $('#cardlore_wb_constant').text(warn).show();
    }
    updateWbHint();
    if ($('#cardlore_wb_digest_box').is(':visible')) renderWbDigestPreview();
}

/** 「查看目录预览」：让用户看到模型实际会收到什么（只显示前 20 条，避免自己把界面撑死） */
function renderWbDigestPreview() {
    const $box = $('#cardlore_wb_digest_box');
    if (!$box.length) return;
    const list = entriesOf(wbSnapshot?.entries ?? {});
    if (!list.length) {
        $box.text(wbTarget ? '这本书是空的：没有可参考的条目。' : '还没选择目标世界书。');
        return;
    }
    const d = worldbookDigest(list, { maxEntries: 20 });
    const head = `<div class="cardlore_wb_digest_head">目录预览（模型实际收到的就是这些）：共 ${d.total} 条，这里显示前 ${d.shown} 条${d.hidden ? `，另有 ${d.hidden} 条未显示` : ''}；常驻 ${d.constantCount} 条 / 约 ${d.constantChars} 字</div>`;
    const rows = d.lines.map(l => `<li>${escapeHtml(l.replace(/^- /, ''))}</li>`).join('');
    $box.html(`${head}<ul class="cardlore_wb_digest_list">${rows}</ul>`);
}

/** 去重开销提示：多送多少字、约多少 token、命中几条全文（只提示，不阻断） */
function updateWbHint(text = null) {
    const $h = $('#cardlore_wb_hint');
    if (!$h.length) return;
    if (wbIsNew()) {
        // 新建模式：先校验名字（名字是硬错误，等点了按钮才报太晚），再讲清这一步的成本与后果
        const checked = validateBookName($('#cardlore_wb_newname').val());
        const tail = '这一步只建世界书，不创建角色卡，也不会自动绑定给任何角色。';
        if (!checked.ok) {
            $h.text(`新建世界书：${checked.error}${tail}`);
            return;
        }
        const existing = findExistingBookName(world_names, checked.name);
        if (existing) {
            $h.text(`⚠ 已经有一本名叫「${existing}」的世界书：写入会覆盖它，所以这里会拒绝并让你改名（那本书一个字都不会动）。`);
            return;
        }
        $h.text(`将新建世界书「${checked.name}」：新书没有旧条目可参考，本次不会发送目录（最省 token）。${tail}建好后可在 ST 书架里随时改名或绑定给某个角色。`);
        return;
    }
    if (!wbSnapshot) {
        $h.text(wbTarget ? '' : '先选择目标世界书，才知道要参考哪些现有条目。');
        return;
    }
    const material = text ?? combinedInputText();
    const dedupe = $('#cardlore_wb_dedupe').prop('checked');
    if (!dedupe) {
        $h.text('未开启去重：不把现有条目发给模型，最省 token；代价是模型看不到旧内容，可能写出与已有条目重复的条目（本地仍会按同名/同关键词把它标成「更新」，但要你自己决定怎么合并）。');
        return;
    }
    const ref = buildReferenceBlock(wbSnapshot.entries, { material, dedupe: true });
    if (!ref.total) {
        $h.text('这本书还是空的：没有可参考的条目，本次输入与不开启去重完全相同。');
        return;
    }
    const baseTokens = estimateTokens(material.length);
    const extraTokens = estimateTokens(ref.chars);
    const pct = baseTokens ? Math.round(extraTokens / baseTokens * 100) : 0;
    $h.text(`将额外发送 ${ref.chars} 字条目目录（约 ${extraTokens} tokens，相当于本次输入的 +${pct}%）：${ref.shown} 条摘要`
        + (ref.expanded ? `，其中 ${ref.expanded} 条命中关键词给全文` : '')
        + (ref.truncated ? '，书中条目较多、目录不完整' : '')
        + '。只影响本次费用，不拦截。');
}

/** 预演一次：选了书就顺手把「参考块」算出来给状态栏用 */
function wbReferenceFor(material) {
    // 新建世界书：没有旧条目，参考块恒为空（连"开关关掉"的分支都不用进）
    if (wbIsNew()) {
        return { text: '', chars: 0, total: 0, shown: 0, expanded: 0, truncated: false, expandedTitles: [], constantCount: 0, constantChars: 0 };
    }
    const dedupe = $('#cardlore_wb_dedupe').prop('checked');
    const entries = wbSnapshot?.entries ?? {};
    return buildReferenceBlock(entries, { material, dedupe });
}

/**
 * 抽取：调模型 → 结构守卫 → 解析成条目 → 本地去重分类 → 渲染预览。
 * 守卫比整卡转换松一档（要求"至少一个条目块"），但硬失败（抽成了卡、零条目）仍重试。
 */
async function aiExtract({ material, ai, useSt, signal, reference = '', onProgress = () => { } }) {
    const promptText = DEFAULT_EXTRACT_PROMPT;
    const send = msgs => (useSt ? aiConvertViaSt(msgs, signal) : aiConvertDirect(msgs, ai, signal));

    let best = '';
    let repaired = false;
    for (let attempt = 1; attempt <= MAX_AI_ATTEMPTS; attempt++) {
        const sys = attempt === 1
            ? promptText
            : `${promptText}\n\n${best.trim() ? EXTRACT_REPAIR_SUFFIX : EXTRACT_EMPTY_SUFFIX}`;
        onProgress({ phase: 'attempt', attempt });
        const res = await send(buildExtractMessages(sys, material, reference));
        const out = stripCodeFence(String(res.content ?? ''));
        onProgress({ phase: 'received', attempt, chars: out.length });
        // 保留"条目块最多"的一份：模型有时后半段跑偏，前半段仍有价值
        if (countEntryBlocks(out) > countEntryBlocks(best)) best = out;
        if (isEntryOutput(best)) {
            repaired = attempt > 1;
            break;
        }
        if (attempt < MAX_AI_ATTEMPTS) {
            console.warn(`[CardLore] 抽取第 ${attempt} 次输出结构不合格（条目块 ${countEntryBlocks(out)} 个），追加修正层重试`);
        }
    }
    return { text: best, pass: isEntryOutput(best), repaired };
}

/**
 * 把模型输出变成可勾选的条目列表（本地判定动作，不交给模型）。
 * @returns {{error?: string, items?: object[], notes?: string[], warnings?: object[], merges?: object[]}}
 */
function buildExtractedEntries(text, material) {
    // 「操作：新增/更新」不是 ST 字段，先抽掉，否则 parser 会把它当未知字段报警告
    const meta = stripExtractMeta(text);
    const ast = parse(meta.text);
    const bookAsts = ast.books.filter(b => b.type === 'world' || b.type === 'embedded');
    if (!bookAsts.length) {
        return { error: '模型输出的内容解析不出任何世界书条目：可以直接重试，或换一个更听话的模型。' };
    }
    const world = buildBook({ type: 'world', entries: bookAsts.flatMap(b => b.entries) });
    if (world.errors.length) {
        return { error: `抽取结果有 ${world.errors.length} 处结构错误（首个：${world.errors[0]}），世界书没有任何改动。可直接重试，让模型按结构重写一次。` };
    }

    // ① 先并掉**同一批次内同名**的条目（同一个对象在长素材里被抽了两遍），
    //    ② 再拿并完之后的结果去跟已有条目比 —— 否则两段同名条目会先各自被标成「冲突」，
    //    用户得手动选两遍，而本质上它们就是一条。
    //    顺序不能反：体检（内容偏长/疑似编造）也要在合并**之后**做，否则两段各 400 字都不报警，
    //    并起来 800 字却没人提示。
    const rawEntries = entriesOf(world.book.entries);
    const merged = wbBatchMergeOn() ? mergeBatchEntries(rawEntries) : { entries: rawEntries, merges: [] };
    const entries = merged.entries;
    const plans = classifyAgainstExisting(entries, wbSnapshot?.entries ?? {});
    const diagnostics = extractionWarnings(entries, material);
    const byUid = new Map(diagnostics.map(d => [String(d.uid), d]));
    const mergedCount = new Map(merged.merges.map(m => [m.title, m.count]));
    const notes = [];
    const mergeNote = describeBatchMerges(merged.merges);
    if (mergeNote) notes.push(mergeNote);

    const items = entries.map((entry, i) => {
        const plan = plans[i] ?? { action: 'new', why: '', matchedUid: null, matchedTitle: '' };
        const warn = byUid.get(String(entry.uid)) ?? null;
        const aiOp = meta.ops[entryTitle(entry)] ?? '';
        let action = plan.action;
        if (aiOp === 'skip') action = 'skip';
        // 新建世界书时没有"已有条目"可比，模型说的「操作：更新」只可能是它自己没看清前提 ——
        // 这时候提示"本地没找到同名条目"是纯噪音（新书里本来什么都没有）
        if (wbSnapshot && action === 'new' && aiOp === 'update') {
            notes.push(`模型认为「${entryTitle(entry)}」是在补充已有条目，但本地没找到同名/同关键词的条目，已按新增处理`);
        }
        const mode = action === 'new' ? 'add' : action === 'update' ? 'replace' : 'skip';
        // 安全默认：新增默认勾选（高疑编造的除外）；更新要覆盖旧内容、冲突要人判断，都不默认勾
        const checked = action === 'new' && warn?.severity !== 'high';
        return {
            entry, action, mode, checked, why: plan.why, matchedUid: plan.matchedUid, matchedTitle: plan.matchedTitle,
            warning: warn, aiOp,
            // >1 表示这一条是几段同名条目并出来的：预览里要显式标出来，不能让条目数莫名变少
            mergedCount: mergedCount.get(entryTitle(entry)) ?? 1,
        };
    });
    return { items, notes, warnings: diagnostics, merges: merged.merges };
}

/** 「跨段同名条目合并」开关的当前值（DOM 拿不到时退回设置值，默认开） */
function wbBatchMergeOn() {
    const $box = $('#cardlore_wb_merge');
    if ($box.length) return $box.prop('checked');
    return extension_settings[MODULE_NAME]?.wbBatchMerge !== false;
}

/** 选中动作的下拉项（冲突没有目标条目，只能「新增」或「跳过」） */
function wbModeOptions(mode, action) {
    const opts = action === 'conflict'
        ? [['add', '新增'], ['skip', '跳过']]
        : [['add', '新增'], ['replace', '替换目标内容'], ['append', '追加到目标末尾'], ['skip', '跳过']];
    return opts.map(([v, t]) => `<option value="${v}"${v === mode ? ' selected' : ''}>${t}</option>`).join('');
}

function renderWbPreview() {
    const $box = $('#cardlore_wb_preview');
    if (!$box.length) return;
    if (!wbResult) { $box.empty(); return; }
    const items = wbResult.items;

    const tag = (it) => {
        if (it.action === 'update') {
            const how = it.why === 'comment' ? '同名' : '同关键词';
            return `<span class="cardlore_wb_tag cardlore_wb_tag_upd" title="命中${how}：${escapeHtml(it.matchedTitle || '')}">更新</span>`;
        }
        if (it.action === 'conflict') {
            return '<span class="cardlore_wb_tag cardlore_wb_tag_conf" title="本批次内有两条条目撞了关键词，但名字不同 —— 不同对象常共用关键词，所以不敢自动合并，由你判断">冲突</span>';
        }
        if (it.action === 'skip') return '<span class="cardlore_wb_tag">跳过</span>';
        return '<span class="cardlore_wb_tag cardlore_wb_tag_new">新增</span>';
    };

    /** 几段同名条目并出来的那一条要显式标出来：条目数莫名变少比重复更可疑 */
    const mergeBadge = (it) => (it.mergedCount > 1
        ? `<span class="cardlore_wb_merge_badge" title="本批次里有 ${it.mergedCount} 条同名条目，已并成这一条：内容按行去重拼接、关键词取并集">合并 ${it.mergedCount}</span>`
        : '');

    const rows = items.map((it, i) => {
        const title = entryTitle(it.entry);
        const keys = entryKeywords(it.entry).join(' / ') || '(无关键词)';
        const content = String(it.entry.content ?? '');
        const shown = escapeHtml(content).slice(0, 180) + (content.length > 180 ? '…' : '');
        return `<tr class="${it.warning?.severity === 'high' ? 'cardlore_wb_row_high' : ''}">
            <td><input type="checkbox" class="cardlore_wb_pick" data-i="${i}"${it.checked ? ' checked' : ''}></td>
            <td>${tag(it)}${mergeBadge(it)}<select class="cardlore_wb_mode" data-i="${i}">${wbModeOptions(it.mode, it.action)}</select></td>
            <td>${escapeHtml(title)}</td>
            <td>${escapeHtml(keys)}</td>
            <td>${shown}</td>
        </tr>`;
    }).join('');

    const countOf = a => items.filter(it => it.action === a).length;
    const isNewBook = Boolean(wbResult.newBook);
    const refNote = isNewBook
        ? ' ｜ 新建世界书：没有旧条目可参考，本次未发送目录'
        : (wbResult.ref?.chars ? ` ｜ 去重参考 ${wbResult.ref.chars} 字` : ' ｜ 未开启去重');
    const tailNote = isNewBook ? '勾选要写入的条目后点「新建并写入」。' : '勾选要写入的条目后点「应用到世界书」。';
    const head = `<div class="cardlore_block">
        <h4>抽取结果：${items.length} 条（新增 ${countOf('new')} · 更新 ${countOf('update')} · 冲突 ${countOf('conflict')}）</h4>
        <div class="cardlore_wb_preview_meta">来源：${escapeHtml(wbResult.via || '')}${wbResult.repaired ? ' · 首次输出跑偏已自动修正' : ''}${refNote}。${tailNote}</div>
        <table class="cardlore_table cardlore_wb_table">
            <thead><tr><th>写入</th><th>判定 / 动作</th><th>条目名</th><th>关键词</th><th>内容（截断）</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>
    </div>`;

    const notes = (wbResult.notes ?? []).map(n => `<li>${escapeHtml(n)}</li>`).join('');
    const warns = (wbResult.warnings ?? []).map(w => `<li${w.severity === 'high' ? ' class="cardlore_wb_warn_high"' : ''}>${escapeHtml(w.message)}</li>`).join('');
    const extra = (notes || warns)
        ? `<div class="cardlore_block cardlore_block_warn"><b>提示（不影响写入，请自行核对）：</b><ul>${notes}${warns}</ul></div>`
        : '';

    $box.html(head + extra);
}

async function onWbRun() {
    const material = combinedInputText();
    if (!material.trim()) {
        setStatus('请先粘贴素材（或导入素材文件），再点「生成条目」。', 'warn');
        return;
    }

    // 体量：抽取模式的输出与输入解耦（4 万字素材也只产十几条），所以不套用转换模式那套
    //「超过 1.2 万字要二次确认」；只在硬上限处拒绝，因为那已经超出模型上下文。
    const budget = classifyInputBudget(material);
    if (budget.level === 'block') {
        setStatus(`素材 ${budget.chars} 字（约 ${budget.tokens} tokens）超出单次抽取上限（约 ${HARD_INPUT_CHARS} 字）：请按章节分多次「生成条目」，每次补一部分。`, 'error');
        return;
    }

    const ai = extension_settings[MODULE_NAME].ai;
    const useSt = ai.apiMode !== 'custom';
    let st = null;
    if (useSt) {
        st = stConnectionInfo();
        if (!st.ok) {
            setStatus('没读到 ST「API 连接」的模型：请先在 ST 顶部「API 连接」里选好来源与模型，或展开「AI 接口设置」切到「自定义接口」。', 'error');
            return;
        }
    } else {
        if (!ai.apiUrl) { setStatus('请先配置 AI 接口地址（展开「AI 接口设置」填写并保存）。', 'error'); return; }
        if (!ai.model) { setStatus('请先填写模型名称（如 gpt-5.4-nano）。', 'error'); return; }
    }

    if (wbTarget && !wbSnapshot) await wbLoadTarget();
    const isNewBook = wbIsNew();
    const ref = wbReferenceFor(material);
    // 常驻成本提示分两种口径：已有书按"现在书里已有的常驻条目"，新书按"这次的条目里标了常驻的"
    const constantWarn = isNewBook ? null : (wbSnapshot ? constantCostWarning(entriesOf(wbSnapshot.entries)) : null);

    aiAbort = new AbortController();
    const signal = aiAbort.signal;
    renderAiButton();
    const startedAt = Date.now();
    let progress = { attempt: 0, chars: 0 };
    const baseLabel = useSt
        ? `正在抽取世界书条目（ST「API 连接」· ${st.model}）…（可点「取消」中断）`
        : '正在抽取世界书条目…（可点「取消」中断）';
    const renderProgress = () => {
        const sec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
        const bits = [];
        if (progress.attempt) bits.push(`第 ${progress.attempt}/${MAX_AI_ATTEMPTS} 次尝试`);
        if (progress.chars) bits.push(`已收 ${progress.chars} 字`);
        bits.push(`已用 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`);
        setStatus(`${baseLabel}｜${bits.join(' · ')}`, 'info');
    };
    let progressTimer = null;
    try {
        setBusy(true, baseLabel);
        progressTimer = setInterval(renderProgress, 1000);
        renderProgress();
        const res = await aiExtract({
            material, ai, useSt, signal,
            reference: ref.text,
            onProgress: info => { progress = { ...progress, ...info }; renderProgress(); },
        });
        if (!res.pass) {
            console.warn('[CardLore] 抽取输出未通过结构守卫，模型输出 >>>', res.text);
            setStatus(`抽取失败：模型输出没有落在「### 条目：」结构内（${res.text.length} 字），素材和世界书都没动，可直接重试或换个模型。`, 'error');
            toastr.warning('输出结构不合格式，世界书未改动（可直接重试）', 'CardLore AI');
            return;
        }
        const built = buildExtractedEntries(res.text, material);
        if (built.error) {
            setStatus(built.error, 'error');
            toastr.error(built.error, 'CardLore AI');
            return;
        }
        wbResult = {
            ...built,
            material,
            // 留住模型原文：切换「跨段同名条目合并」时能在本地重算预览，不必再花一次请求
            rawText: res.text,
            ref,
            newBook: isNewBook,
            via: useSt ? `ST「API 连接」· ${st.model}` : `自定义接口 · ${ai.model}`,
            repaired: res.repaired,
        };
        // 新建书：按本次条目预告这本书的常驻成本（写完才知道就晚了，这里就该看清）
        const newBookWarn = isNewBook ? constantCostWarning(built.items.map(it => it.entry), { forNewBook: true }) : null;
        if (isNewBook) {
            if (newBookWarn) $('#cardlore_wb_constant').text(newBookWarn).show();
            else $('#cardlore_wb_constant').hide().text('');
        }
        renderWbPreview();
        const bits = [`抽取完成：${built.items.length} 条条目`];
        if (built.merges?.length) bits.push(`${built.merges.length} 组同名条目已合并（见预览里的「合并 N」）`);
        if (built.warnings?.length) bits.push(`${built.warnings.length} 条提示`);
        if (constantWarn) bits.push('目标书常驻条目较多（见上方提示）');
        if (newBookWarn) bits.push('新书的常驻条目较多（见上方提示）');
        setStatus(bits.join('，') + (isNewBook ? '。填好新书名字后点「新建并写入」。' : '。勾选后点「应用到世界书」。'), 'warn');
    } catch (err) {
        if (isAbortError(err)) {
            console.warn('[CardLore] 抽取被中断', err);
            setStatus(describeAbortError(err), 'warn');
            return;
        }
        console.error('[CardLore] 抽取失败', err);
        const tip = useSt ? '' : '（若这个接口不可用，可在「AI 接口设置 → 调用方式」切到「使用 ST 当前连接」）';
        setStatus(`抽取失败：${err.message || err}${tip}`, 'error');
        toastr.error(String(err.message || err), 'CardLore AI');
    } finally {
        clearInterval(progressTimer);
        aiAbort = null;
        renderAiButton();
        setBusy(false);
    }
}

async function onWbApply() {
    if (!wbResult) { setStatus('请先点「生成条目」，再应用到世界书。', 'warn'); return; }
    const isNewBook = Boolean(wbResult.newBook);

    let newName = '';
    if (isNewBook) {
        const checked = validateBookName($('#cardlore_wb_newname').val());
        if (!checked.ok) {
            setStatus(checked.error, 'error');
            $('#cardlore_wb_newname').trigger('focus');
            return;
        }
        // 重名就拒绝：saveWorldInfo 是整本覆盖写，同名直接写下去等于把别人那本书清空
        const existing = findExistingBookName(world_names, checked.name);
        if (existing) {
            setStatus(`已经有一本名叫「${existing}」的世界书了：为避免覆盖它，请换个名字再点「新建并写入」。`, 'error');
            return;
        }
        newName = checked.name;
    } else if (!wbTarget || !wbSnapshot) {
        setStatus('请先选择目标世界书（没有的话先在 ST 的世界书面板里建一本空的）。', 'error');
        return;
    }

    // 从 DOM 读回用户最后的勾选与动作（渲染后用户可能改过）
    $('#cardlore_wb_preview .cardlore_wb_pick').each(function () {
        const i = Number($(this).attr('data-i'));
        if (wbResult.items[i]) wbResult.items[i].checked = $(this).prop('checked');
    });
    $('#cardlore_wb_preview .cardlore_wb_mode').each(function () {
        const i = Number($(this).attr('data-i'));
        if (wbResult.items[i]) wbResult.items[i].mode = String($(this).val() || 'skip');
    });

    const picked = wbResult.items.filter(it => it.checked && it.mode !== 'skip');
    if (!picked.length) {
        setStatus('没有勾选任何条目：世界书不会改动。', 'warn');
        return;
    }

    // 「新建世界书」同样是"只增不减"：上一本还在就再建一本（名字不同 ⇒ 两本并存）。只提示不拦。
    const previousBooks = isNewBook ? describeResidue(refreshResidueNote('再点「新建并写入」会再建一本', { force: true })) : '';

    try {
        setBusy(true, isNewBook ? '正在新建世界书…' : '正在写入世界书…');
        const payload = picked.map(it => ({ entry: it.entry, action: it.action, matchedUid: it.matchedUid, mode: it.mode }));
        const onProgress = msg => setStatus(msg, 'info');
        const counts = isNewBook
            ? await createWorldbookWithEntries({ bookName: newName, items: payload, onProgress })
            : await applyEntriesToWorldbook({
                bookName: wbTarget,
                items: payload,
                expectedFingerprint: wbSnapshot.fingerprint,
                onProgress,
            });

        if (isNewBook) {
            rememberCreated({ bookName: newName, duplicate: Boolean(previousBooks) });
            toastr.success(`已新建世界书「${newName}」：写入 ${counts.added} 条条目（没有创建角色卡）`, 'CardLore');
            if (previousBooks) {
                toastr.warning(`上一版（${previousBooks}）没有删除，世界书列表里现在有两本。要覆盖请先删掉旧的那本。`, 'CardLore', { timeOut: 12000 });
            }
            setStatus(`✅ 已新建世界书「${newName}」：${counts.added} 条条目（跳过 ${counts.skipped}）。没有创建角色卡 —— 需要的话可在 ST「世界书」面板里把它绑定给任意角色，或留作常驻世界书。`, 'info');
            wbResult = null;
            $('#cardlore_wb_preview').empty();
            $('#cardlore_wb_constant').hide().text('');
            await refreshWorldbookSelect({ reload: true });
            // 选中刚建的书：顺手就能继续往里补条目，也省得用户去列表里找
            $('#cardlore_wb_select').val(newName);
            await wbLoadTarget();
            return;
        }

        toastr.success(`世界书「${wbTarget}」已更新：新增 ${counts.added} 条 · 替换 ${counts.updated} 条 · 追加 ${counts.appended} 条`, 'CardLore');
        setStatus(`✅ 已写入「${wbTarget}」：新增 ${counts.added} / 替换 ${counts.updated} / 追加 ${counts.appended} / 跳过 ${counts.skipped}。`, 'info');
        wbResult = null;
        $('#cardlore_wb_preview').empty();
        await wbLoadTarget();
    } catch (err) {
        console.error('[CardLore] 写入世界书失败', err);
        setStatus(`${isNewBook ? '新建世界书失败' : '写入世界书失败'}：${err.message || err}`, 'error');
        toastr.error(String(err.message || err), 'CardLore');
    } finally {
        setBusy(false);
    }
}

/* ---------------- 解析预览 ---------------- */

function onParse() {
    const aiNote = lastAiNote;
    lastAiNote = '';
    const text = combinedInputText();
    if (!text.trim()) {
        setStatus('请先粘贴文本或添加素材文件。', 'warn');
        return;
    }

    const ast = parse(text);
    const card = buildCard(ast);
    // 世界书（兼容旧【角色书】区块：条目并入世界书，不再生成内嵌 character_book）
    const bookAsts = ast.books.filter(b => b.type === 'world' || b.type === 'embedded');
    let world = null;
    if (bookAsts.length) {
        const combined = { type: 'world', entries: bookAsts.flatMap(b => b.entries) };
        world = buildBook(combined);
    }

    // 解析保真自检：有内容确实没落位时显式告警，而不是静默写出一张缺内容的卡。
    // 只在解析「完全干净」（无错误也无告警）时跑，避免和已有告警重复报同一件事。
    const parseErrors = ast.errors.length + card.errors.length + (world?.errors?.length ?? 0);
    const parseWarnings = ast.warnings.length + card.warnings.length + (world?.warnings?.length ?? 0);
    if (!parseErrors && !parseWarnings) {
        const outputText = buildOutputText([
            ...Object.values(card.createSave).filter(v => typeof v === 'string'),
            ...(card.createSave.alternate_greetings ?? []),
            ...Object.values(world?.book?.entries ?? {}).flatMap(e => [e.comment, ...(e.key ?? []), e.content]),
        ]);
        const missing = collectMissingLines(text, outputText);
        if (isFidelityAlarm(missing, text)) {
            const head = missing.slice(0, 3).map(m => `第 ${m.line} 行「${m.snippet}…」`).join('、');
            ast.warnings.push({
                line: missing[0].line,
                message: `有 ${missing.length} 行内容没有写入角色卡（${head}）：请检查这些行的字段名是否写成「名称/描述/人格/开场白/系统提示/深度提示/作者注」标准写法`,
            });
        }
    }

    lastResult = { ast, card, world };
    applyArmed = false;
    $('#cardlore_apply').text('应用：创建角色+世界书');
    renderPreview(aiNote);
}

function collectErrors(result) {
    const errors = [
        ...result.ast.errors.map(e => (e.line ? `L${e.line}: ` : '') + e.message),
        ...result.card.errors,
        ...(result.world?.errors ?? []),
    ];
    return errors;
}

function collectWarnings(result) {
    return [
        ...result.ast.warnings.map(w => (w.line ? `L${w.line}: ` : '') + w.message),
        ...result.card.warnings,
        ...(result.world?.warnings ?? []),
    ];
}

/**
 * 渲染解析预览。
 * @param {string} [aiNote] 紧随解析摘要显示的「AI 适配完成」提示（可选）
 */
function renderPreview(aiNote = '') {
    const r = lastResult;
    if (!r) return;
    const errors = collectErrors(r);
    const warnings = collectWarnings(r);

    // 角色卡字段（剔除空值）
    const cardFields = Object.entries(r.card.createSave)
        .filter(([, v]) => (Array.isArray(v) ? v.length > 0 : v !== '' && v !== null && v !== undefined))
        .map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(Array.isArray(v) ? v.join(' | ') : String(v)).slice(0, 200)}</td></tr>`)
        .join('');

    // 世界书条目（兼容 buildBook 结果形状；旧【角色书】条目的 V2 字段也能显示）
    const bookHtml = (book, label) => {
        if (!book) return '';
        const entries = book.book?.entries ?? book.characterBook?.entries;
        if (!entries) return '';
        const rows = Object.values(entries).map(e => {
            const keyList = Array.isArray(e.key) ? e.key : (Array.isArray(e.keys) ? e.keys : []);
            const content = String(e.content ?? '');
            const pos = typeof e.position === 'string' ? e.position
                : e.position === 0 ? 'before'
                    : e.position === 1 ? 'after'
                        : String(e.position ?? '');
            const order = e.order ?? e.insertion_order ?? '';
            const depth = e.depth ?? '';
            const constant = e.constant ? ' 常量' : '';
            return `<tr><td>${escapeHtml(keyList.join(', ') || '(无关键词)')}</td><td>${escapeHtml(content).slice(0, 120)}</td><td>pos=${escapeHtml(pos)} ord=${escapeHtml(order)} dep=${escapeHtml(depth)}${constant}</td></tr>`;
        }).join('');
        return `<h4>${escapeHtml(label)}（${Object.keys(entries).length} 条）</h4>
            <table class="cardlore_table"><thead><tr><th>关键词</th><th>内容</th><th>参数</th></tr></thead><tbody>${rows}</tbody></table>`;
    };

    // 诊断列表按「模板」折叠：整本小说这种自由文本会为每一行产生一条「无法归属」告警
    // （50 万字约 2.4 万条），全量渲染成 <li> 就是几万个 DOM 节点 —— 解析本身只要 7 ms，卡死的是这里。
    const errView = groupDiagnostics(errors, PREVIEW_GROUP_LIMIT);
    const warnView = groupDiagnostics(warnings, PREVIEW_GROUP_LIMIT);
    const diagList = (view) => view.groups
        .map(g => `<li>${escapeHtml(g.text)}${g.count > 1 ? ` <b>×${g.count}</b>` : ''}</li>`)
        .join('') + (view.hidden ? `<li class="cardlore_diag_more">…另有 ${view.hidden} 条同类提示，已折叠（完整清单见控制台）</li>` : '');
    const errorsHtml = errView.total
        ? `<div class="cardlore_block cardlore_block_error"><b>✖ 错误（${errView.total}）— 修复后再应用：</b><ul>${diagList(errView)}</ul></div>`
        : '<div class="cardlore_block cardlore_block_ok">✅ 校验通过，可应用</div>';
    const warningsHtml = warnView.total
        ? `<div class="cardlore_block cardlore_block_warn"><b>⚠ 警告（${warnView.total}）：</b><ul>${diagList(warnView)}</ul>${warnView.total > 200 ? '<div class="cardlore_diag_hint">文本里有大量行没有归属，像是小说/散文这类自由文本：建议先按章节分段，或先用「AI 适配」整理成固定字段结构。</div>' : ''}</div>`
        : '';

    $('#cardlore_preview').html(`
        <div class="cardlore_block">
            <h4>角色卡：${escapeHtml(r.card.createSave.name || '(未命名)')}</h4>
            <table class="cardlore_table"><tbody>${cardFields || '<tr><td colspan="2">（无字段）</td></tr>'}</tbody></table>
        </div>
        ${bookHtml(r.world, '世界书')}
        ${errorsHtml}
        ${warningsHtml}
    `);
    const summary = `解析完成：${errors.length ? `发现 ${errors.length} 个错误` : '无错误'}，${warnings.length} 条警告。`;
    const hint = errors.length ? ' 可使用「AI适配」进行一键适配「特定格式」。' : '';
    setStatus(summary + hint + (aiNote ? ' ' + aiNote : ''), errors.length ? 'warn' : 'info');
}

/* ---------------- 应用 / 导出 ---------------- */

async function onApply() {
    const r = lastResult;
    if (!r) {
        setStatus('请先点击「解析预览」。', 'warn');
        return;
    }
    const errors = collectErrors(r);
    if (errors.length) {
        setStatus(`存在 ${errors.length} 个错误，请修复后重试。首个错误：${errors[0]}`, 'error');
        return;
    }

    const settings = extension_settings[MODULE_NAME];
    // 动手之前先看一眼上一版还在不在：宿主对角色卡/世界书都是"只增不减"，再点一次只会多一份。
    // 只提示不拦（不进 collectErrors、不禁用按钮）—— 删不删是用户的事。
    const previous = describeResidue(refreshResidueNote(undefined, { force: true }));
    if (settings.confirmBeforeCreate && !applyArmed) {
        applyArmed = true;
        $('#cardlore_apply').text('再次点击确认创建');
        setStatus(`再次点击「应用」确认创建。将新建角色卡，并保存/绑定世界书。${previous ? `注意：上一版 ${previous} 还在，这次会再建一份。` : ''}`, 'warn');
        setTimeout(() => {
            applyArmed = false;
            $('#cardlore_apply').text('应用：创建角色+世界书');
        }, 5000);
        return;
    }

    try {
        setBusy(true, '正在应用…');
        const { avatar, bookName } = await applyToST({
            createSave: r.card.createSave,
            cardData: r.card.cardData,
            worldBook: r.world?.book ?? null,
            settings,
            onProgress: msg => setStatus(msg, 'info'),
        });
        // 记下这次的产物：下次打开/动手前用它对当前列表判"上一版还在不在"
        rememberCreated({ charName: r.card.createSave.name, avatar, bookName, duplicate: Boolean(previous) });
        // 上一版没删的情况下明确说一句：此刻列表里确实已经有同名两份了
        if (previous) {
            toastr.warning(`上一版（${previous}）没有删除，现在列表里有两份。要覆盖请先删掉旧的那份再点「应用」。`, 'CardLore', { timeOut: 12000 });
        }
        toastr.success(`角色「${r.card.createSave.name}」创建成功`, 'CardLore');
        try {
            selectCharacterById(avatar);
        } catch { /* 选中失败不影响主流程 */ }
        $('#cardlore_popup').hide();
    } catch (err) {
        console.error('[CardLore] apply failed', err);
        setStatus(`应用失败：${err.message || err}`, 'error');
        toastr.error(String(err.message || err), 'CardLore');
    } finally {
        setBusy(false);
    }
}

function onExport() {
    const r = lastResult;
    if (!r) {
        setStatus('请先点击「解析预览」。', 'warn');
        return;
    }
    const base = r.card.createSave.name || 'character';
    downloadJson(`${base}.card.json`, r.card.cardData);
    if (r.world) downloadJson(`${base}.worldbook.json`, r.world.book);
    setStatus('已导出 JSON 文件（角色卡 / 世界书）。', 'info');
}
