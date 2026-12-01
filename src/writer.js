/**
 * writer.js — 将构建结果写回 SillyTavern（基于 1.18.0 源码实测的稳定路径）
 *
 * 落盘路径（方案文档 §6 路径 A/B 的组合）：
 *  1) 世界书：saveWorldInfo 直写（POST /api/worldinfo/edit）
 *  2) 卡片关联：cardData.data.extensions.world = bookName
 *     （ST 以 data.extensions.world 识别角色-世界书绑定）
 *  3) 角色卡：POST /api/characters/import（file_type=json）导入，
 *     服务端 readFromV2 保留 data.extensions.*，
 *     不触碰 create_save/DOM，天然规避「编辑模式 vs 新建模式」状态问题。
 */
import { getRequestHeaders, name1, getCharacters } from '../../../../../script.js';
import { saveWorldInfo, updateWorldInfoList, getFreeWorldName, deleteWorldInfo, loadWorldInfo, createWorldInfoEntry, world_names } from '../../../../world-info.js';
import { mergeEntryUpdate, fingerprintWorldbook, validateBookName, findExistingBookName } from './worldbook.js';

/**
 * @param {object} params
 * @param {object} params.createSave       buildCard() 产出的 create_save 形状（用于命名/后缀）
 * @param {object} params.cardData         buildCard() 产出的角色卡 V2 data
 * @param {object|null} params.worldBook   buildBook() 产出的世界书（ST entries 格式）
 * @param {object} params.settings         插件设置（bookNameSuffix 等）
 * @param {(msg: string) => void} [params.onProgress]
 * @returns {Promise<{avatar: string, bookName: string}>}
 */
export async function applyToST({ createSave, cardData, worldBook, settings, onProgress = () => { } }) {
    let bookName = '';

    // 1) 世界书落盘
    if (worldBook && Object.keys(worldBook.entries).length > 0) {
        bookName = getFreeWorldName(`${createSave.name}${settings?.bookNameSuffix ?? '的世界书'}`);
        onProgress(`保存世界书「${bookName}」…`);
        await saveWorldInfo(bookName, worldBook, true);
        await updateWorldInfoList();
    }

    // 2) 卡片关联世界书
    if (bookName) {
        cardData.data.extensions.world = bookName;
    }

    // 3) 导入角色卡（JSON）
    // ⚠️ 这一段失败必须把第 1 步刚建的世界书删掉。顺序是「先存书、再导卡」，中间失败时原来
    //    什么都不回滚 —— 用户的世界书列表里会留下一本**没有任何角色指向**的孤儿书，
    //    而且它名字带 (1)，下次再应用又会新建一本 (2)，一轮一轮攒下去。
    try {
        onProgress('导入角色卡…');
        const file = new File([JSON.stringify(cardData, null, 2)], `${createSave.name}.json`, { type: 'application/json' });
        const formData = new FormData();
        formData.append('avatar', file);
        formData.append('file_type', 'json');
        formData.append('user_name', name1);

        const response = await fetch('/api/characters/import', {
            method: 'POST',
            headers: getRequestHeaders({ omitContentType: true }),
            body: formData,
            cache: 'no-cache',
        });

        const result = await response.json().catch(() => ({}));
        // ST 的失败分支是 `response.send({ error: true })`（error 是布尔），所以不能只把它拼进消息里
        if (!response.ok || result.error || !result.file_name) {
            throw new Error(
                typeof result.error === 'string'
                    ? result.error
                    : `角色卡导入失败（HTTP ${response.status}）`,
            );
        }

        await getCharacters();
        return { avatar: `${result.file_name}.png`, bookName };
    } catch (err) {
        if (bookName) {
            onProgress(`角色卡导入失败，回滚世界书「${bookName}」…`);
            try {
                const removed = await deleteWorldInfo(bookName);
                if (!removed) {
                    console.warn('[CardLore] 世界书回滚未生效（deleteWorldInfo 返回 false）', bookName);
                    err.message = `${err.message}（另：世界书「${bookName}」未能自动回滚，请手动删除）`;
                }
            } catch (rollbackErr) {
                // 回滚失败不能盖掉原始错误，但要留痕，让用户知道要去手动清一本
                console.error('[CardLore] 世界书回滚失败', rollbackErr);
                err.message = `${err.message}（另：世界书「${bookName}」回滚失败，请手动删除）`;
            }
        }
        throw err;
    }
}

/**
 * 把条目摊进 `data.entries`（「写入已有书」与「新建书」共用这一段）。
 *
 * uid 一律走 ST 的 createWorldInfoEntry（内部 getFreeWorldEntryUid）：
 * **绝不能自己算 max(uid)+1** —— 撞号会静默覆盖一条旧条目。
 *
 * @param {{bookName: string, data: object, items: any[], onProgress?: (msg: string) => void}} params
 * @returns {{added: number, updated: number, appended: number, skipped: number, total: number}}
 */
function scatterItems({ bookName, data, items, onProgress = () => { } }) {
    const counts = { added: 0, updated: 0, appended: 0, skipped: 0, total: items.length };
    for (const item of items) {
        const mode = item?.mode ?? (item?.action === 'update' ? 'replace' : 'add');
        if (!item?.entry || mode === 'skip') { counts.skipped += 1; continue; }

        if (mode === 'replace' || mode === 'append') {
            const key = String(item.matchedUid);
            const target = data.entries[key];
            if (target && typeof target === 'object') {
                if (mode === 'append') {
                    target.content = [String(target.content ?? '').trim(), String(item.entry.content ?? '').trim()].filter(Boolean).join('\n\n');
                    mergeEntryUpdate(target, { key: item.entry.key, keysecondary: item.entry.keysecondary, content: target.content });
                    counts.appended += 1;
                } else {
                    mergeEntryUpdate(target, item.entry);
                    counts.updated += 1;
                }
                continue;
            }
            // 目标没了（预览后被删；新建书本来就没有旧条目）→ 降级为新增，而不是静默丢掉这条
            onProgress(`条目「${item.entry.comment || item.entry.key?.[0] || '?'}」的目标条目不存在，按新增写入`);
        }

        const created = createWorldInfoEntry(bookName, data);
        if (!created) { counts.skipped += 1; continue; }
        Object.assign(created, item.entry, { uid: created.uid });
        counts.added += 1;
    }
    return counts;
}

/**
 * 「世界书补充」：把预览里勾选的条目写进**已有**世界书（不新建卡、不新建书）。
 *
 * 与 applyToST 的关键差别：
 *  - 不建新书 ⇒ 不需要回滚（写失败时旧书还是旧的，saveWorldInfo 是整本一次写入）
 *  - 用 loadWorldInfo 拿到的是 ST 缓存里的**副本**（world-info.js 的 worldInfoCache 是
 *    cloneOnGet），所以本地改动必须靠 saveWorldInfo 落盘，改完不回写就等于没做
 *
 * @param {object} params
 * @param {string} params.bookName 目标世界书名
 * @param {{entry: object, action: 'new'|'update', matchedUid: any, mode: 'add'|'replace'|'append'|'skip'}[]} params.items
 * @param {string} [params.expectedFingerprint] 预览时的书指纹（worldbook.fingerprintWorldbook），用来发现"预览之后被改过"
 * @param {(msg: string) => void} [params.onProgress]
 * @returns {Promise<{added: number, updated: number, appended: number, skipped: number, total: number}>}
 */
export async function applyEntriesToWorldbook({ bookName, items, expectedFingerprint = '', onProgress = () => { } }) {
    if (!bookName) throw new Error('没有选择目标世界书');
    if (!Array.isArray(items) || !items.length) throw new Error('没有要写入的条目');

    const data = await loadWorldInfo(bookName);
    if (!data || typeof data !== 'object') throw new Error(`读不到世界书「${bookName}」：它可能已被删除或重命名，请刷新列表后重试`);
    if (!data.entries || typeof data.entries !== 'object') data.entries = {};

    // 全量覆盖写的固有问题：预览之后用户若在 ST 面板里手改过，这里会把改动一起冲掉。
    // 用指纹兜底（条目数 + 每条 uid/注释/内容长度），不一致就宁可让用户重来一次。
    if (expectedFingerprint) {
        const now = fingerprintWorldbook(data.entries);
        if (now !== expectedFingerprint) {
            throw new Error('这本世界书在我们预览之后被改动过（条目数或内容变了），为避免覆盖你刚才的手改，已中止写入。请重新点一次「生成条目」再应用');
        }
    }

    const counts = scatterItems({ bookName, data, items, onProgress });

    onProgress(`写入世界书「${bookName}」…`);
    await saveWorldInfo(bookName, data, true);
    await updateWorldInfoList();
    return counts;
}

/**
 * 「仅创建世界书」：用抽取结果**新建**一本世界书，全程不碰角色卡。
 *
 * 和 `createNewWorldInfo()`（宿主那个）的区别，以及为什么不用它：
 *  - 宿主版会先写一本空书、再自己刷新列表，而且会去动 `#world_editor_select`（替用户打开编辑器）；
 *    我们是"攒好条目一次写"，没有「写了一半的空书」这种中间态
 *  - 宿主版名称重复时走 ST 自己的确认逻辑（非交互模式只会弹一条**英文** toastr 并返回 false），
 *    这里直接给中文错误并说明不会覆盖 —— 用户能看懂发生了什么
 *  - uid 仍然走 createWorldInfoEntry，不自己算
 *
 * @param {object} params
 * @param {string} params.bookName 新书名（用 validateBookName 校验过）
 * @param {{entry: object, mode: 'add'|'replace'|'append'|'skip'}[]} params.items
 * @param {(msg: string) => void} [params.onProgress]
 * @returns {Promise<{added: number, updated: number, appended: number, skipped: number, total: number}>}
 */
export async function createWorldbookWithEntries({ bookName, items, onProgress = () => { } }) {
    const checked = validateBookName(bookName);
    if (!checked.ok) throw new Error(checked.error);
    const name = checked.name;
    if (!Array.isArray(items) || !items.length) throw new Error('没有要写入的条目');

    // 内存里的 world_names 可能已经过期（用户刚在 ST 面板或另一个标签页建过同名的书）：
    // 覆盖整本世界书是不可逆的，这里先按服务端列表刷新一次再判重 —— 宁可多一个请求
    await updateWorldInfoList();
    const existing = findExistingBookName(world_names, name);
    if (existing) {
        throw new Error(`已经有一本名叫「${existing}」的世界书了：为避免覆盖它，请换个名字（世界书名不区分大小写）。`);
    }

    // 新书从零开始：没有旧条目可比对，也就没有「更新/追加」的目标
    const data = { entries: {} };
    const counts = scatterItems({ bookName: name, data, items, onProgress });
    if (!counts.added) throw new Error('没有任何条目被写入：请检查勾选后再试。');

    onProgress(`新建世界书「${name}」…`);
    await saveWorldInfo(name, data, true);
    await updateWorldInfoList();

    // saveWorldInfo → _save 只发 POST、**不看 HTTP 状态**（也没返回值），
    // 所以"真的写成功了"只能靠列表回读确认；否则一次失败的写入会被当成成功报给用户
    if (!findExistingBookName(world_names, name)) {
        throw new Error(`新建没有生效：世界书列表里没有「${name}」。请到 ST 的「世界书」面板确认，或稍后重试。`);
    }
    return counts;
}

/** 下载 JSON 文件（导出路径） */
export function downloadJson(filename, data) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
