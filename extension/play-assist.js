import { saveChatConditional } from '/script.js';
import { getContext } from '/scripts/extensions.js';

/**
 * Lightweight RP play-assist:
 * 1) Per-message ⭐ bookmark (`extra.rp_star`) so post-RP card-editing AI spots key floors via `inspect_chat_index`.
 * 2) Optional per-message OOC visual fold (`extra.rp_folded`) — keeps OOC intact in prompt history (100% cache hit!)
 *    while collapsing it into a tidy 1-line bar for clean reading.
 * 3) Also renders compact fold bars for Agent tool-result messages (`extra.rp_tool_result`).
 */

function updateMessageVisuals(messageId) {
    const context = getContext();
    const msg = context?.chat?.[messageId];
    const mesEl = document.querySelector(`.mes[mesid="${messageId}"]`);
    if (!msg || !mesEl) return;

    // 1. Mount tiny action icons in .extraMesButtons
    const btnRow = mesEl.querySelector('.extraMesButtons');
    if (btnRow && !msg.extra?.rp_tool_result) {
        let starBtn = btnRow.querySelector('.rps-star-btn');
        if (!starBtn) {
            starBtn = document.createElement('div');
            starBtn.className = 'mes_button fa-solid fa-star rps-mes-btn rps-star-btn';
            starBtn.title = '⭐ 标记此楼给改卡 AI 重点查看（Shift+点击可附短备注）';
            starBtn.addEventListener('click', async e => {
                e.stopPropagation();
                await toggleStar(messageId, e.shiftKey);
            });
            btnRow.prepend(starBtn);
        }
        starBtn.classList.toggle('rps-starred', Boolean(msg.extra?.rp_star));

        let foldBtn = btnRow.querySelector('.rps-fold-btn');
        if (!foldBtn) {
            foldBtn = document.createElement('div');
            foldBtn.className = 'mes_button fa-solid fa-compress rps-mes-btn rps-fold-btn';
            foldBtn.title = '视觉折叠/展开本楼（例如折叠 OOC 讨论；留在历史中不破坏缓存）';
            foldBtn.addEventListener('click', async e => {
                e.stopPropagation();
                await toggleFold(messageId);
            });
            btnRow.prepend(foldBtn);
        }
        foldBtn.classList.toggle('rps-fold-on', Boolean(msg.extra?.rp_folded));
    }

    // 2. Render ⭐ note tag if present
    const mesBlock = mesEl.querySelector('.mes_block');
    const mesText = mesEl.querySelector('.mes_text');
    let starTag = mesEl.querySelector('.rps-star-tag');
    if (msg.extra?.rp_star) {
        if (!starTag && mesBlock && mesText) {
            starTag = document.createElement('div');
            starTag.className = 'rps-star-tag';
            mesBlock.insertBefore(starTag, mesText);
        }
        if (starTag) {
            const note = msg.extra.rp_star_note ? `：${msg.extra.rp_star_note}` : '';
            starTag.textContent = `⭐ 已标记给改卡 AI 重点看${note}`;
        }
    } else {
        starTag?.remove();
    }

    // 3. Render OOC visual fold or Agent tool-result fold
    const isToolResult = Boolean(msg.extra?.rp_tool_result);
    const isFolded = Boolean(msg.extra?.rp_folded);
    let foldBar = mesEl.querySelector('.rps-fold-bar');

    mesEl.classList.toggle('rps-tool-result-msg', isToolResult);
    mesEl.classList.toggle('rps-folded', !isToolResult && isFolded);

    if (isToolResult || isFolded) {
        const label = isToolResult
            ? (msg.extra.rp_tool_summary || 'RP Studio 工具返回结果（点击展开/收起）')
            : `已折叠 OOC / 讨论（第 ${messageId} 楼 · ${msg.is_user ? '用户' : 'AI'} · 保留上下文保缓存，点击展开）`;

        if (!foldBar && mesBlock && mesText) {
            foldBar = document.createElement('div');
            foldBar.className = 'rps-fold-bar';
            foldBar.addEventListener('click', () => {
                const open = mesEl.classList.toggle('rps-unfolded');
                foldBar.textContent = `${open ? '▾' : '▸'} ${foldBar.dataset.label}`;
            });
            mesBlock.insertBefore(foldBar, mesText);
        }
        if (foldBar) {
            foldBar.dataset.label = label;
            const open = mesEl.classList.contains('rps-unfolded');
            foldBar.textContent = `${open ? '▾' : '▸'} ${label}`;
        }
    } else {
        mesEl.classList.remove('rps-unfolded');
        foldBar?.remove();
    }
}

async function toggleStar(messageId, askNote = false) {
    const context = getContext();
    const msg = context?.chat?.[messageId];
    if (!msg) return;
    msg.extra ??= {};

    if (askNote) {
        const note = window.prompt('给改卡 AI 留一句短备注（留空取消）:', msg.extra.rp_star_note || '');
        if (note === null) return;
        msg.extra.rp_star = true;
        msg.extra.rp_star_note = note.trim();
    } else {
        msg.extra.rp_star = !msg.extra.rp_star;
        if (!msg.extra.rp_star) delete msg.extra.rp_star_note;
    }

    updateMessageVisuals(messageId);
    await saveChatConditional();
}

async function toggleFold(messageId) {
    const context = getContext();
    const msg = context?.chat?.[messageId];
    if (!msg) return;
    msg.extra ??= {};
    msg.extra.rp_folded = !msg.extra.rp_folded;
    updateMessageVisuals(messageId);
    await saveChatConditional();
}

export function refreshAllPlayAssist() {
    const chat = getContext()?.chat ?? [];
    for (let i = 0; i < chat.length; i++) {
        updateMessageVisuals(i);
    }
}

export function initPlayAssist() {
    const { eventSource, eventTypes } = getContext();
    eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, updateMessageVisuals);
    eventSource.on(eventTypes.USER_MESSAGE_RENDERED, updateMessageVisuals);
    eventSource.on(eventTypes.MESSAGE_UPDATED, updateMessageVisuals);
    eventSource.on(eventTypes.MESSAGE_SWIPED, updateMessageVisuals);
    eventSource.on(eventTypes.CHAT_CHANGED, () => setTimeout(refreshAllPlayAssist, 140));
    setTimeout(refreshAllPlayAssist, 200);
}
