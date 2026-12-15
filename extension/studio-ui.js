import { getCharacters, getOneCharacter, printCharactersDebounced } from '/script.js';
import { getContext } from '/scripts/extensions.js';
import { Popup, POPUP_TYPE } from '/scripts/popup.js';
import { reloadEditor, updateWorldInfoList, world_info, worldInfoCache } from '/scripts/world-info.js';
import { bridgeApi } from './api.js';
import { getAgentConfig, saveAgentConfig } from './agent-loop.js';
import {
    applyCompaction,
    clearPendingDraft,
    computeCompactRangeInfo,
    computeSmartCompactAdvice,
    DEFAULT_COMPACT_TEMPLATE,
    estimateRangeFreedTokens,
    generateCompactDraft,
    getCompactConfig,
    getPendingDraft,
    isCompactDraftRunning,
    manualRecallSearch,
    rollbackLastCompaction,
    saveCompactConfig,
    setPendingDraft,
} from './compaction.js';
import { fmtK, fmtUsd, getSessionTelemetrySummary } from './telemetry.js';

function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function renderColorizedDiff(diffText, untracked = []) {
    const lines = [];
    if (untracked.length > 0) {
        lines.push(`<span class="rps-diff-meta">新增未跟踪文件：\n${untracked.map(f => `  + ${escapeHtml(f)}`).join('\n')}</span>`);
    }
    if (!diffText && untracked.length === 0) {
        return '<span class="rps-hint">工作区当前干净，暂无未提交改动。</span>';
    }
    for (const rawLine of String(diffText || '').split(/\r?\n/)) {
        const esc = escapeHtml(rawLine);
        if (rawLine.startsWith('diff --git') || rawLine.startsWith('--- ') || rawLine.startsWith('+++ ')) {
            lines.push(`<span class="rps-diff-meta">${esc}</span>`);
        } else if (rawLine.startsWith('@@')) {
            lines.push(`<span class="rps-diff-hunk">${esc}</span>`);
        } else if (rawLine.startsWith('+')) {
            lines.push(`<span class="rps-diff-add">${esc}</span>`);
        } else if (rawLine.startsWith('-')) {
            lines.push(`<span class="rps-diff-del">${esc}</span>`);
        } else {
            lines.push(`<span class="rps-diff-ctx">${esc}</span>`);
        }
    }
    return lines.join('');
}

function getExtraBooksForAvatar(avatar) {
    const stem = String(avatar ?? '').replace(/\.[^.]+$/, '');
    const entry = world_info?.charLore?.find(book => book?.name === stem);
    return Array.isArray(entry?.extraBooks) ? entry.extraBooks : [];
}

async function refreshSillyTavernAfterPack(packResult) {
    const context = getContext();
    try {
        await getCharacters();
        if (packResult.avatar) {
            await getOneCharacter(packResult.avatar);
        }
        printCharactersDebounced();
    } catch (e) {
        console.warn('[rp-studio] 刷新角色列表时警告:', e);
    }

    try {
        if (Array.isArray(packResult.worlds_written) && packResult.worlds_written.length > 0) {
            await updateWorldInfoList();
            for (const w of packResult.worlds_written) {
                worldInfoCache.delete(w.name);
                reloadEditor(w.name, false);
                await context?.eventSource?.emit(context.eventTypes.WORLDINFO_UPDATED, w.name, null);
            }
        }
    } catch (e) {
        console.warn('[rp-studio] 刷新世界书缓存时警告:', e);
    }
}

export async function openStudioModal(initialTab = 'workspace') {
    const panel = document.createElement('div');
    panel.className = 'rps-modal';
    panel.innerHTML = `
        <div class="rps-row" style="justify-content:space-between">
            <h3 style="margin:0">RP Studio</h3>
            <span data-rps="health" class="rps-hint">正在检查后端插件连接…</span>
        </div>
        <div class="rps-tabs">
            <button type="button" class="rps-tab-btn" data-tab="compact">大幕压缩 (/compact)</button>
            <button type="button" class="rps-tab-btn" data-tab="workspace">工作区 & Git Diff</button>
            <button type="button" class="rps-tab-btn" data-tab="refs">只读参考库</button>
            <button type="button" class="rps-tab-btn" data-tab="telemetry">本局缓存诊断</button>
            <button type="button" class="rps-tab-btn" data-tab="usage">全局用量账单</button>
        </div>
        <div data-rps="body"></div>
        <div data-rps="status" class="rps-hint" role="status" aria-live="polite"></div>
    `;

    const bodyEl = panel.querySelector('[data-rps="body"]');
    const healthEl = panel.querySelector('[data-rps="health"]');
    const statusEl = panel.querySelector('[data-rps="status"]');
    let activeTab = initialTab;

    const setStatus = (msg, isError = false) => {
        statusEl.textContent = msg;
        statusEl.style.color = isError ? '#ff7b72' : '';
    };

    const popup = new Popup(panel, POPUP_TYPE.TEXT, '', {
        wide: true,
        large: true,
        okButton: '关闭',
        allowVerticalScrolling: true,
    });

    async function checkHealth() {
        try {
            const h = await bridgeApi.health();
            healthEl.textContent = `✓ 后端在线 · 参考目录 ${h.reference_roots_count} 个`;
            healthEl.className = 'rps-hint rps-good';
            return true;
        } catch (err) {
            healthEl.textContent = `✗ 后端未连接（请开启 enableServerPlugins: true 并重启酒馆）`;
            healthEl.className = 'rps-hint rps-bad';
            setStatus(err.message, true);
            return false;
        }
    }

    async function renderWorkspaceTab() {
        const context = getContext();
        const cfg = getAgentConfig(context);
        let cards = [];
        let repos = [];
        try {
            const [cRes, rRes] = await Promise.all([bridgeApi.listCards(), bridgeApi.listRepos()]);
            cards = cRes.cards ?? [];
            repos = rRes.repos ?? [];
        } catch (err) {
            bodyEl.innerHTML = `<div class="rps-section"><div class="rps-bad">${escapeHtml(err.message)}</div></div>`;
            return;
        }

        const repoOptions = repos.map(r => {
            const label = `${r.repo_id}（${r.card_name || r.avatar}${r.dirty ? ' · 有未写回改动' : ''}）`;
            return `<option value="${escapeHtml(r.repo_id)}" ${r.repo_id === cfg.repoId ? 'selected' : ''}>${escapeHtml(label)}</option>`;
        }).join('');

        const cardOptions = cards.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');

        bodyEl.innerHTML = `
            <div class="rps-section">
                <div class="rps-row" style="justify-content:space-between">
                    <h4>1. 当前聊天启用「改卡 Agent 工具」</h4>
                    <label class="rps-row">
                        <input type="checkbox" data-ui="agentToggle" ${cfg.agentEnabled ? 'checked' : ''} />
                        <b>启用（兼容小猫之神）</b>
                    </label>
                </div>
                <div class="rps-row">
                    <label style="flex:1">绑定卡包工作区
                        <select data-ui="repoSelect" class="text_pole">
                            <option value="">（未绑定工作区）</option>
                            ${repoOptions}
                        </select>
                    </label>
                    <label style="width:130px">自动步数上限
                        <input data-ui="maxSteps" class="text_pole" type="number" min="1" max="9999" value="${cfg.maxSteps}" />
                    </label>
                </div>
                <div class="rps-hint">启用后，本聊天的 AI 可用 <code>rp-tool</code> 块读取聊天记录（含全部 Swipes 与 ⭐ 标星楼层）、查阅参考库并局部修改下方 Git 工作区；不会直接覆盖活卡。</div>
            </div>

            <div class="rps-section">
                <h4>2. 解包现有角色卡 / 新建角色卡工作区</h4>
                <div class="rps-row">
                    <select data-ui="cardPick" class="text_pole" style="flex:1">${cardOptions || '<option value="">无角色卡</option>'}</select>
                    <button type="button" class="menu_button" data-ui="btnUnpack">解包/重新同步到 Git</button>
                </div>
                <div class="rps-row">
                    <input data-ui="newCardName" class="text_pole" style="flex:1" placeholder="或输入新角色名，从零新建角色卡工作区…" />
                    <button type="button" class="menu_button" data-ui="btnCreate">新建卡工作区</button>
                </div>
            </div>

            <div class="rps-section">
                <div class="rps-row" style="justify-content:space-between">
                    <h4>3. 改动审查（Git Diff）与安全写回酒馆</h4>
                    <div class="rps-row">
                        <button type="button" class="menu_button" data-ui="btnRefreshDiff">刷新 Diff</button>
                        <button type="button" class="menu_button" data-ui="btnValidate">防炸校验</button>
                        <button type="button" class="menu_button" data-ui="btnDiscard">撤销未提交改动</button>
                        <button type="button" class="menu_button" data-ui="btnPack" style="border-color:#7ee787">确认写回酒馆</button>
                    </div>
                </div>
                <div class="rps-row">
                    <input data-ui="commitMsg" class="text_pole" style="flex:1" placeholder="可选 Git 提交说明（写回时一并记录版本，如：根据第20-35楼OOC优化语气范例）" />
                </div>
                <div data-ui="diffBox" class="rps-diff-box"><span class="rps-hint">请先选择或解包一个工作区。</span></div>
                <details data-ui="logDetails">
                    <summary class="rps-hint" style="cursor:pointer">查看历史 Git 版本与回滚</summary>
                    <div data-ui="logList" class="rps-modal" style="margin-top:6px; gap:4px"></div>
                </details>
            </div>
        `;

        const q = k => bodyEl.querySelector(`[data-ui="${k}"]`);

        async function refreshDiffAndLog() {
            const repoId = q('repoSelect').value;
            if (!repoId) {
                q('diffBox').innerHTML = '<span class="rps-hint">尚未绑定工作区。</span>';
                q('logList').innerHTML = '';
                return;
            }
            try {
                const [d, logRes] = await Promise.all([bridgeApi.gitDiff(repoId), bridgeApi.gitLog(repoId, 15)]);
                q('diffBox').innerHTML = renderColorizedDiff(d.diff, d.untracked);
                q('logList').innerHTML = (logRes.commits ?? []).map(c => `
                    <div class="rps-row" style="justify-content:space-between; flex-wrap:nowrap; font-size:12px">
                        <span style="min-width:0; word-break:break-word"><code>${escapeHtml(c.hash)}</code> ${escapeHtml(c.message)} <span class="rps-muted">(${escapeHtml(c.date.slice(0, 16))})</span></span>
                        <button type="button" class="menu_button" data-rollback="${escapeHtml(c.hash)}" style="padding:2px 8px; font-size:11.5px; white-space:nowrap; flex-shrink:0">恢复到此版</button>
                    </div>
                `).join('') || '<span class="rps-hint">暂无提交记录。</span>';

                q('logList').querySelectorAll('[data-rollback]').forEach(btn => {
                    btn.addEventListener('click', async () => {
                        const hash = btn.dataset.rollback;
                        if (!window.confirm(`确认将工作区恢复到历史提交 ${hash}？（恢复后可先在 Diff 核对，再决定是否写回酒馆）`)) return;
                        try {
                            const res = await bridgeApi.gitRollback(repoId, hash);
                            setStatus(res.note || `已恢复到 ${hash}`);
                            await refreshDiffAndLog();
                        } catch (err) { setStatus(err.message, true); }
                    });
                });
            } catch (err) {
                setStatus(err.message, true);
            }
        }

        async function syncSelectedRepoToChat() {
            const repoId = q('repoSelect').value;
            const found = repos.find(r => r.repo_id === repoId);
            await saveAgentConfig({
                agentEnabled: q('agentToggle').checked,
                repoId,
                avatar: found?.avatar ?? '',
                maxSteps: Number(q('maxSteps').value) || 20,
            });
        }

        q('agentToggle').addEventListener('change', async () => {
            await syncSelectedRepoToChat();
            setStatus(q('agentToggle').checked ? '已在本聊天开启改卡 Agent 工具。' : '已关闭本聊天的改卡 Agent 工具。');
        });
        q('repoSelect').addEventListener('change', async () => {
            await syncSelectedRepoToChat();
            await refreshDiffAndLog();
        });
        q('maxSteps').addEventListener('change', syncSelectedRepoToChat);
        q('maxSteps').addEventListener('input', syncSelectedRepoToChat);

        q('btnUnpack').addEventListener('click', async () => {
            const avatar = q('cardPick').value;
            if (!avatar) return;
            try {
                setStatus(`正在解包 ${avatar}（含关联与额外绑定世界书）…`);
                const extra_worlds = getExtraBooksForAvatar(avatar);
                const res = await bridgeApi.unpackCard({ avatar, extra_worlds });
                await saveAgentConfig({ repoId: res.repo_id, avatar });
                setStatus(`已解包「${res.manifest.cardName || avatar}」到工作区 ${res.repo_id}。`);
                await renderWorkspaceTab();
            } catch (err) { setStatus(err.message, true); }
        });

        q('btnCreate').addEventListener('click', async () => {
            const name = q('newCardName').value.trim();
            if (!name) return setStatus('请先输入新角色名称。', true);
            try {
                const res = await bridgeApi.createCard({ name });
                await saveAgentConfig({ repoId: res.repo_id, avatar: res.manifest.avatarFilename });
                setStatus(`已新建角色卡工作区 ${res.repo_id}，现在可以开启 Agent 一起写卡。`);
                await renderWorkspaceTab();
            } catch (err) { setStatus(err.message, true); }
        });

        q('btnRefreshDiff').addEventListener('click', refreshDiffAndLog);

        q('btnValidate').addEventListener('click', async () => {
            const repoId = q('repoSelect').value;
            if (!repoId) return;
            try {
                const v = await bridgeApi.validateWorkspace(repoId);
                if (v.valid) {
                    setStatus(`✓ 校验通过${v.warnings.length ? `（${v.warnings.length} 条警告：${v.warnings.join('；')}）` : '，无报错。'}`);
                } else {
                    setStatus(`✗ 校验失败：${v.errors.join(' | ')}`, true);
                }
            } catch (err) { setStatus(err.message, true); }
        });

        q('btnDiscard').addEventListener('click', async () => {
            const repoId = q('repoSelect').value;
            if (!repoId) return;
            if (!window.confirm('确认撤销当前工作区中所有未提交的改动？')) return;
            try {
                await bridgeApi.gitRollback(repoId, 'HEAD');
                setStatus('已还原所有未提交改动。');
                await refreshDiffAndLog();
            } catch (err) { setStatus(err.message, true); }
        });

        q('btnPack').addEventListener('click', async () => {
            const repoId = q('repoSelect').value;
            if (!repoId) return setStatus('请先选择一个工作区。', true);
            try {
                setStatus('正在校验、备份并写回酒馆…');
                const msg = q('commitMsg').value.trim() || `pack: sync ${repoId} to SillyTavern`;
                const res = await bridgeApi.packCard(repoId, msg);
                await refreshSillyTavernAfterPack(res);
                q('commitMsg').value = '';
                setStatus(`✓ 已写回「${res.card_name}」并刷新酒馆缓存（已自动备份，Git 提交 ${res.commit || '无新提交'}）。`);
                toastr.success(`已同步回酒馆：${res.card_name}`, 'RP Studio');
                await refreshDiffAndLog();
            } catch (err) {
                setStatus(err.message, true);
                toastr.error(err.message, 'RP Studio 写回失败');
            }
        });

        await refreshDiffAndLog();
    }

    async function renderRefsTab() {
        let cfg;
        let rootsInfo;
        try {
            [cfg, rootsInfo] = await Promise.all([bridgeApi.getConfig(), bridgeApi.listRefRoots()]);
        } catch (err) {
            bodyEl.innerHTML = `<div class="rps-section"><div class="rps-bad">${escapeHtml(err.message)}</div></div>`;
            return;
        }

        const roots = cfg.referenceRoots ?? [];
        const statusMap = new Map((rootsInfo.roots ?? []).map(r => [r.id, r]));

        bodyEl.innerHTML = `
            <div class="rps-section">
                <h4>只读参考资料库配置（默认留空，完全不预填个人路径）</h4>
                <div class="rps-hint">添加本地纯文本小说/设定文件夹路径后，改卡 Agent 即可通过逐层浏览、模糊找文件、关键词 Grep 与章节目录跳读查阅（100% 只读，自动支持 UTF-8 / GB18030 / UTF-16）。</div>
                <div data-ref="list" class="rps-modal" style="gap:6px"></div>
                <div class="rps-row">
                    <input data-ref="newId" class="text_pole" style="width:150px" placeholder="目录别名（如 novels）" />
                    <input data-ref="newPath" class="text_pole" style="flex:1" placeholder="本机绝对路径（例如 /path/to/your/folder）" />
                    <button type="button" class="menu_button" data-ref="btnAdd">添加目录</button>
                </div>
            </div>
            <div class="rps-section">
                <h4>Git 卡包工作区存储根目录</h4>
                <div class="rps-hint">留空则默认存放在当前 SillyTavern 用户目录内的 <code>rp-studio-repos</code>（当前生效：<code>${escapeHtml(cfg.effectiveReposDir)}</code>）。</div>
                <div class="rps-row">
                    <input data-ref="reposDir" class="text_pole" style="flex:1" value="${escapeHtml(cfg.reposDir || '')}" placeholder="留空使用默认目录" />
                    <button type="button" class="menu_button" data-ref="btnSaveReposDir">保存目录设置</button>
                </div>
            </div>
        `;

        const q = k => bodyEl.querySelector(`[data-ref="${k}"]`);
        const listEl = q('list');

        if (roots.length === 0) {
            listEl.innerHTML = '<div class="rps-hint">当前未挂载任何参考目录。</div>';
        } else {
            roots.forEach((r, idx) => {
                const info = statusMap.get(r.id);
                const stateText = r.enabled === false
                    ? '已停用'
                    : info?.readable
                        ? `✓ 可读（顶层 ${info.top_entries} 项）`
                        : '✗ 路径不存在或不可读';
                const stateCls = r.enabled === false ? 'rps-muted' : info?.readable ? 'rps-good' : 'rps-bad';
                const row = document.createElement('div');
                row.className = 'rps-row';
                row.style.justifyContent = 'space-between';
                row.innerHTML = `
                    <label class="rps-row" style="flex:1">
                        <input type="checkbox" ${r.enabled !== false ? 'checked' : ''} />
                        <b>${escapeHtml(r.id)}</b>
                        <code style="font-size:11.5px">${escapeHtml(r.path)}</code>
                        <span class="rps-hint ${stateCls}">${stateText}</span>
                    </label>
                    <button type="button" class="menu_button" style="padding:2px 8px">移除</button>
                `;
                row.querySelector('input').addEventListener('change', async e => {
                    roots[idx].enabled = e.target.checked;
                    await bridgeApi.saveConfig({ ...cfg, referenceRoots: roots });
                    setStatus('已更新目录启用状态。');
                    await renderRefsTab();
                });
                row.querySelector('button').addEventListener('click', async () => {
                    roots.splice(idx, 1);
                    await bridgeApi.saveConfig({ ...cfg, referenceRoots: roots });
                    setStatus('已移除参考目录。');
                    await renderRefsTab();
                });
                listEl.appendChild(row);
            });
        }

        q('btnAdd').addEventListener('click', async () => {
            const id = q('newId').value.trim();
            const p = q('newPath').value.trim();
            if (!id || !p) return setStatus('请同时填写目录别名和路径。', true);
            roots.push({ id, path: p, enabled: true });
            try {
                await bridgeApi.saveConfig({ ...cfg, referenceRoots: roots });
                setStatus(`已添加只读参考目录「${id}」。`);
                await renderRefsTab();
            } catch (err) { setStatus(err.message, true); }
        });

        q('btnSaveReposDir').addEventListener('click', async () => {
            try {
                await bridgeApi.saveConfig({ ...cfg, reposDir: q('reposDir').value.trim() });
                setStatus('已保存工作区根目录设置。');
                await renderRefsTab();
            } catch (err) { setStatus(err.message, true); }
        });
    }

    function fmtGap(sec) {
        if (sec === null || sec === undefined) return '-';
        if (sec < 60) return `${sec}s`;
        const mins = Math.floor(sec / 60);
        const rem = sec % 60;
        if (mins < 60) return `${mins}m${rem ? `${rem}s` : ''}`;
        const hrs = Math.floor(mins / 60);
        return `${hrs}h${mins % 60}m`;
    }

    function renderTelemetryTab() {
        const s = getSessionTelemetrySummary();
        const mc = s.missCauses ?? {};
        const timelineSource = s.combinedRows ?? s.rows ?? [];
        const tableRows = timelineSource.slice().reverse().map(r => {
            const deltaText = r.promptDelta === null ? '' : r.promptDelta >= 0 ? ` (+${fmtK(r.promptDelta)})` : ` (${fmtK(r.promptDelta)})`;
            const deltaCls = r.promptDelta !== null && r.promptDelta < -1500 ? 'rps-bad' : 'rps-muted';
            const hitCls = r.hitPct === null ? 'rps-muted' : r.hitPct >= 85 ? 'rps-good' : r.hitPct >= 30 ? 'rps-warn' : 'rps-bad';
            const diagCls = r.level === 'good' ? 'rps-good' : r.level === 'warn' ? 'rps-warn' : r.level === 'bad' ? 'rps-bad' : 'rps-muted';
            const rowCls = r.isOp
                ? 'rps-row-op'
                : (r.hitPct !== null && r.hitPct < 10 && r.causeKey !== 'first' ? 'rps-row-miss' : '');
            const floorCell = r.isOp ? escapeHtml(r.floorLabel || '后台') : `#${r.floor}`;
            return `
                <tr class="${rowCls}">
                    <td>${floorCell}</td>
                    <td>${fmtGap(r.gapSec)}</td>
                    <td><code>${escapeHtml(r.model.replace(/^gemini-/, 'g'))}</code></td>
                    <td>${fmtK(r.promptTokens)}<span class="${deltaCls}">${deltaText}</span></td>
                    <td class="${hitCls}"><b>${r.hitPct !== null ? `${r.hitPct}%` : '-'}</b></td>
                    <td>${fmtK(r.thoughtTokens)}</td>
                    <td>${fmtK(r.outputTokens)}</td>
                    <td>${fmtUsd(r.costTotal) || '-'}</td>
                    <td class="${diagCls}">${escapeHtml(r.diagnosis)}</td>
                </tr>
            `;
        }).join('');

        const opsBreakdown = [];
        if (s.compactCount > 0) opsBreakdown.push(`大幕压缩 <b>${s.compactCount}</b> 次 (${fmtUsd(s.compactCost) || '$0'})`);
        if (s.recallCount > 0) opsBreakdown.push(`无痕闪回 <b>${s.recallCount}</b> 次 (${fmtUsd(s.recallCost) || '$0'})`);
        const opsBreakdownHtml = opsBreakdown.length > 0
            ? `（其中正常对话 ${fmtUsd(s.chatCostTotal) || '$0'} + ${opsBreakdown.join(' + ')}）`
            : '';

        bodyEl.innerHTML = `
            <div class="rps-section">
                <h4>当前聊天缓存与思考统计</h4>
                <div>已记录 AI 回复轮数：<b>${s.turns}</b> · 正常轮平均缓存命中率：<b>${s.hitRate !== null ? `${s.hitRate}%` : '-'}</b></div>
                <div>累计输入：<b>${fmtK(s.allPromptTotal ?? s.promptTotal)}</b>（命中 <b>${fmtK(s.allCachedTotal ?? s.cachedTotal)}</b>）· 思考：<b>${fmtK(s.allThoughtTotal ?? s.thoughtTotal)}</b> · 输出：<b>${fmtK(s.allOutputTotal ?? s.outputTotal)}</b></div>
                <div>预估总费用：<b>${fmtUsd(s.costTotal) || '$0'}</b>${opsBreakdownHtml} · 隐式缓存累计省下 <b class="rps-good">${fmtUsd(s.savedTotal) || '$0'}</b></div>
                <div class="rps-hint">0% 归零归因汇总：上下文裁剪/归档 <b class="rps-bad">${mc.pruned ?? 0}</b> 次 · 客户端前缀分叉 <b class="rps-bad">${mc.prefix_broken ?? 0}</b> 次 · 长间隔超时 <b class="rps-warn">${mc.idle_timeout ?? 0}</b> 次 · AI Studio 漂移 <b class="rps-warn">${mc.server_miss ?? 0}</b> 次 · 切模型 <b>${mc.model_switch ?? 0}</b> 次</div>
            </div>
            <div class="rps-section">
                <h4>逐轮缓存时间轴诊断（最新在前）</h4>
                ${tableRows ? `
                    <div class="rps-timeline-wrap">
                        <table class="rps-timeline-table">
                            <thead>
                                <tr>
                                    <th>楼层</th><th>间隔</th><th>模型</th><th>输入(增减)</th><th>命中</th><th>思考</th><th>输出</th><th>费用</th><th>自动归因</th>
                                </tr>
                            </thead>
                            <tbody>${tableRows}</tbody>
                        </table>
                    </div>
                ` : '<div class="rps-hint">暂无记录（开启流式生成后自动记录每轮明细）。</div>'}
            </div>
        `;
    }

    const usageState = {
        preset: '7d',
        groupBy: 'auto',
        startDate: '',
        endDate: '',
        cnyRate: Number(window.localStorage.getItem('rps_cny_rate') || '7.25') || 7.25,
    };

    function fmtMoney(usd) {
        const u = Number(usd) || 0;
        const usdStr = u === 0 ? '$0' : u < 0.01 ? `$${u.toFixed(4)}` : `$${u.toFixed(3)}`;
        if (usageState.cnyRate > 0) {
            const cny = u * usageState.cnyRate;
            const cnyStr = cny === 0 ? '¥0' : cny < 0.1 ? `¥${cny.toFixed(3)}` : `¥${cny.toFixed(2)}`;
            return `${usdStr} (${cnyStr})`;
        }
        return usdStr;
    }

    function fmtTokCompact(n) {
        const v = Number(n) || 0;
        if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
        if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
        return String(v);
    }

    async function renderUsageTab() {
        const queryPayload = {
            preset: usageState.preset,
            group_by: usageState.groupBy,
        };
        if (usageState.preset === 'custom') {
            if (usageState.startDate) queryPayload.start_ms = new Date(`${usageState.startDate}T00:00:00`).getTime();
            if (usageState.endDate) queryPayload.end_ms = new Date(`${usageState.endDate}T23:59:59.999`).getTime();
        }

        let data;
        try {
            data = await bridgeApi.queryUsage(queryPayload);
        } catch (err) {
            bodyEl.innerHTML = `<div class="rps-section"><div class="rps-bad">${escapeHtml(err.message)}</div></div>`;
            return;
        }

        const t = data.totals;
        const maxBucketCost = Math.max(0.0001, ...(data.buckets ?? []).map(b => b.totalCost));
        const inputRatio = t.totalCost > 0 ? Math.round(((t.inputCost + t.cachedCost) / t.totalCost) * 100) : 0;
        const outputRatio = t.totalCost > 0 ? 100 - inputRatio : 0;

        const bucketRows = (data.buckets ?? []).slice().reverse().map(b => {
            const pct = Math.min(100, Math.round((b.totalCost / maxBucketCost) * 100));
            const hitCls = b.hitRate === null ? 'rps-muted' : b.hitRate >= 85 ? 'rps-good' : b.hitRate >= 40 ? 'rps-warn' : 'rps-bad';
            return `
                <tr>
                    <td><b>${escapeHtml(b.period)}</b></td>
                    <td>${b.calls}</td>
                    <td>${fmtTokCompact(b.promptTokens)} <span class="${hitCls}">(${b.hitRate ?? 0}%)</span></td>
                    <td>${fmtTokCompact(b.thoughtTokens)}</td>
                    <td>${fmtTokCompact(b.outputTokens)}</td>
                    <td><b>${fmtMoney(b.totalCost)}</b></td>
                    <td><div class="rps-bar-track"><div class="rps-bar-fill" style="width:${pct}%"></div></div></td>
                    <td class="rps-good">${fmtMoney(b.savedCost)}</td>
                </tr>
            `;
        }).join('');

        const modelRows = (data.by_model ?? []).map(m => `
            <tr>
                <td><code>${escapeHtml(m.model)}</code></td>
                <td>${m.calls}</td>
                <td>${fmtTokCompact(m.promptTokens)} <span class="rps-muted">(命中 ${m.hitRate ?? 0}%)</span></td>
                <td>${fmtTokCompact(m.thoughtTokens)}</td>
                <td>${fmtTokCompact(m.outputTokens)}</td>
                <td>${fmtMoney(m.inputCost + m.cachedCost)}</td>
                <td>${fmtMoney(m.outputCost)}</td>
                <td><b>${fmtMoney(m.totalCost)}</b></td>
                <td class="rps-good">${fmtMoney(m.savedCost)}</td>
            </tr>
        `).join('');

        const presetOptions = [
            ['today', '今日（按小时）'],
            ['24h', '近 24 小时'],
            ['7d', '近 7 天'],
            ['30d', '近 30 天'],
            ['month', '本月'],
            ['all', '全部历史'],
            ['custom', '自定义日期'],
        ].map(([v, label]) => `<option value="${v}" ${usageState.preset === v ? 'selected' : ''}>${label}</option>`).join('');

        const groupOptions = [
            ['auto', '自动粒度'],
            ['hour', '按小时'],
            ['day', '按天'],
            ['month', '按月'],
        ].map(([v, label]) => `<option value="${v}" ${usageState.groupBy === v ? 'selected' : ''}>${label}</option>`).join('');

        bodyEl.innerHTML = `
            <div class="rps-section">
                <div class="rps-row" style="justify-content:space-between">
                    <div class="rps-row">
                        <select data-u="preset" class="text_pole" style="width:auto">${presetOptions}</select>
                        <select data-u="groupBy" class="text_pole" style="width:auto">${groupOptions}</select>
                        <label class="rps-row" style="font-size:12px">汇率 ¥/$
                            <input data-u="cnyRate" class="text_pole" type="number" step="0.05" min="0" style="width:70px" value="${usageState.cnyRate}" title="填 0 隐藏人民币换算" />
                        </label>
                    </div>
                    <div class="rps-row">
                        <button type="button" class="menu_button" data-u="btnBackfill" title="扫描现有聊天里的纯数字 rp_telemetry 去重补录进全局账单">从历史聊天补录</button>
                        <button type="button" class="menu_button" data-u="btnCsv">导出 CSV</button>
                    </div>
                </div>
                ${usageState.preset === 'custom' ? `
                    <div class="rps-row">
                        <label>开始 <input data-u="startDate" class="text_pole" type="date" value="${escapeHtml(usageState.startDate)}" /></label>
                        <label>结束 <input data-u="endDate" class="text_pole" type="date" value="${escapeHtml(usageState.endDate)}" /></label>
                        <button type="button" class="menu_button" data-u="btnApplyCustom">查询</button>
                    </div>
                ` : ''}
                <div class="rps-kpi-grid">
                    <div class="rps-kpi-card">
                        <span class="rps-kpi-label">区间总花费（输入 ${inputRatio}% / 输出 ${outputRatio}%）</span>
                        <span class="rps-kpi-value">${fmtMoney(t.totalCost)}</span>
                        <span class="rps-hint">未命中 ${fmtUsd(t.inputCost) || '$0'} · 缓存 ${fmtUsd(t.cachedCost) || '$0'} · 输出 ${fmtUsd(t.outputCost) || '$0'}</span>
                    </div>
                    <div class="rps-kpi-card">
                        <span class="rps-kpi-label">隐式缓存累计省下</span>
                        <span class="rps-kpi-value rps-good">${fmtMoney(t.savedCost)}</span>
                        <span class="rps-hint">平均命中率：<b>${t.hitRate !== null ? `${t.hitRate}%` : '-'}</b></span>
                    </div>
                    <div class="rps-kpi-card">
                        <span class="rps-kpi-label">调用次数（含重摇/工具/后台）</span>
                        <span class="rps-kpi-value">${t.calls} 次</span>
                        <span class="rps-hint">全局账本总记录：${data.total_ledger_records} 条</span>
                    </div>
                    <div class="rps-kpi-card">
                        <span class="rps-kpi-label">Token 总消耗</span>
                        <span class="rps-kpi-value">${fmtTokCompact(t.promptTokens + t.thoughtTokens + t.outputTokens)}</span>
                        <span class="rps-hint">输入 ${fmtTokCompact(t.promptTokens)} · 思考 ${fmtTokCompact(t.thoughtTokens)} · 输出 ${fmtTokCompact(t.outputTokens)}</span>
                    </div>
                </div>
            </div>

            <div class="rps-section">
                <h4>各时段费用与 Token 明细（粒度：${data.group_by === 'hour' ? '按小时' : data.group_by === 'month' ? '按月' : '按天'}，最新在前）</h4>
                ${bucketRows ? `
                    <div class="rps-timeline-wrap">
                        <table class="rps-timeline-table">
                            <thead>
                                <tr><th>时段</th><th>次数</th><th>输入(命中%)</th><th>思考</th><th>输出</th><th>费用</th><th>花费对比</th><th>缓存省下</th></tr>
                            </thead>
                            <tbody>${bucketRows}</tbody>
                        </table>
                    </div>
                ` : '<div class="rps-hint">该时段暂无记录。如果昨天已用过 RP Studio，点右上角「从历史聊天补录」即可把之前各聊天的用量一键导入全局账本。</div>'}
            </div>

            <div class="rps-section">
                <h4>按模型拆分</h4>
                ${modelRows ? `
                    <div class="rps-timeline-wrap" style="max-height:180px">
                        <table class="rps-timeline-table">
                            <thead>
                                <tr><th>模型</th><th>次数</th><th>输入(命中)</th><th>思考</th><th>输出</th><th>输入费</th><th>输出费</th><th>合计</th><th>省下</th></tr>
                            </thead>
                            <tbody>${modelRows}</tbody>
                        </table>
                    </div>
                ` : '<div class="rps-hint">暂无模型明细。</div>'}
            </div>
        `;

        const uq = k => bodyEl.querySelector(`[data-u="${k}"]`);
        uq('preset').addEventListener('change', e => {
            usageState.preset = e.target.value;
            renderUsageTab();
        });
        uq('groupBy').addEventListener('change', e => {
            usageState.groupBy = e.target.value;
            renderUsageTab();
        });
        uq('cnyRate').addEventListener('change', e => {
            const val = Math.max(0, Number(e.target.value) || 0);
            usageState.cnyRate = val;
            window.localStorage.setItem('rps_cny_rate', String(val));
            renderUsageTab();
        });
        uq('btnApplyCustom')?.addEventListener('click', () => {
            usageState.startDate = uq('startDate').value;
            usageState.endDate = uq('endDate').value;
            renderUsageTab();
        });
        uq('btnBackfill').addEventListener('click', async () => {
            try {
                setStatus('正在扫描历史聊天中的纯数字用量记录（不读取正文）…');
                const res = await bridgeApi.backfillUsage();
                setStatus(`✓ 已扫描 ${res.files_scanned} 个聊天文件，新补录 ${res.added} 条记录（全局账本共 ${res.total_records} 条）。`);
                await renderUsageTab();
            } catch (err) {
                setStatus(err.message, true);
            }
        });
        uq('btnCsv').addEventListener('click', async () => {
            try {
                const res = await bridgeApi.exportUsageCsv(queryPayload);
                const blob = new Blob([res.csv], { type: 'text/csv;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = res.filename;
                a.click();
                URL.revokeObjectURL(url);
                setStatus(`已导出 ${res.row_count} 行到 ${res.filename}。`);
            } catch (err) {
                setStatus(err.message, true);
            }
        });
    }

    const compactUiState = {
        lastRecallText: '',
    };

    function fmtMoneySigned(usd) {
        const v = Number(usd) || 0;
        const sign = v > 0 ? '+' : v < 0 ? '-' : '';
        return `${sign}${fmtMoney(Math.abs(v))}`;
    }

    function renderAdviceCardHtml(advice) {
        const tempIcon = advice.cacheTemp === 'cold' ? '🔴' : advice.cacheTemp === 'cooling' ? '🟡' : '🟢';
        const tempCls = advice.cacheTemp === 'cold' ? 'rps-bad' : advice.cacheTemp === 'cooling' ? 'rps-warn' : 'rps-good';
        const verdictCls = advice.level === 'strong'
            ? 'rps-bad'
            : advice.level === 'recommended'
                ? 'rps-warn'
                : advice.level === 'watch'
                    ? 'rps-warn'
                    : 'rps-good';
        const beText = !Number.isFinite(advice.breakEvenTurns)
            ? '暂难回本'
            : advice.breakEvenTurns <= 0
                ? '0 轮（当场立省）'
                : `约 ${Math.round(advice.breakEvenTurns)} 轮回本`;
        const netCls = advice.horizonNetSaving > 0.05 ? 'rps-good' : advice.horizonNetSaving < -0.05 ? 'rps-bad' : 'rps-muted';
        const modeTag = advice.willUseFullText ? '完整原文模式' : '热缓存直读 + 锚点表';
        const upfrontMain = advice.hasPendingDraft
            ? (advice.upfrontNetCost <= 0
                ? `当场省 ${fmtUsd(-advice.upfrontNetCost)}`
                : `净投入 ${fmtUsd(advice.upfrontNetCost)}`)
            : `草案 ${fmtUsd(advice.draftCostNow)} + 重建 ${fmtUsd(advice.rebuildCost)}`;
        const upfrontSub = advice.hasPendingDraft
            ? `已有草案（免草案费）· 压后首轮重建 ${fmtUsd(advice.rebuildCost)}`
            : advice.willUseFullText
                ? `含完整原文 ~${fmtK(advice.estDraftTailTokens)} 未命中输入`
                : `复用热缓存已省约 ${fmtUsd(advice.savedByCacheReuse)} 重复原文费`;
        const breakSub = advice.cacheTemp !== 'cold' && !advice.hasPendingDraft
            ? (advice.breakReturnBonus >= 0
                ? `休前趁热压：下次冷启动立赚 ${fmtUsd(advice.breakReturnBonus)}`
                : `若压完立刻休息：距首轮回本还差 ${fmtUsd(-advice.breakReturnBonus)}`)
            : `单次冷启动可减负 ${fmtUsd(advice.netFreedTokens * advice.pricing.input / 1e6)}`;

        return `
            <div class="rps-advice-card rps-advice-${advice.level}">
                <div class="rps-row" style="justify-content:space-between">
                    <span class="${verdictCls}" style="font-weight:700;font-size:13px">${escapeHtml(advice.verdictTitle)}</span>
                    <div class="rps-row" style="gap:8px;font-size:11.5px">
                        <span class="${tempCls}">${tempIcon} ${escapeHtml(advice.cacheTempLabel)}</span>
                        <span class="rps-muted">· ${escapeHtml(modeTag)}</span>
                    </div>
                </div>
                <div style="font-size:12px;line-height:1.5">${escapeHtml(advice.summaryText)}</div>
                <div class="rps-advice-grid">
                    <div class="rps-kpi-card">
                        <span class="rps-kpi-label">本次压缩成本</span>
                        <span class="rps-kpi-value" style="font-size:13.5px">${escapeHtml(upfrontMain)}</span>
                        <span class="rps-hint">${escapeHtml(upfrontSub)}</span>
                    </div>
                    <div class="rps-kpi-card">
                        <span class="rps-kpi-label">上下文减负 & 单轮省</span>
                        <span class="rps-kpi-value" style="font-size:13.5px">${fmtK(advice.range.contextTokens)} → ${fmtK(advice.postContextTokens)} <span class="rps-good">(-${fmtK(advice.netFreedTokens)})</span></span>
                        <span class="rps-hint">压后每轮均省 <b>${fmtUsd(advice.savingPerTurn) || '$0'}</b>（约 ${fmtK(advice.estNewArchiveTokens)} 档案）</span>
                    </div>
                    <div class="rps-kpi-card">
                        <span class="rps-kpi-label">回本周期</span>
                        <span class="rps-kpi-value" style="font-size:13.5px">${escapeHtml(beText)}</span>
                        <span class="rps-hint">等效冷未命中率 <b>${Math.round(advice.pColdEff * 100)}%</b>（基础 ${Math.round(advice.pColdBase * 100)}%）</span>
                    </div>
                    <div class="rps-kpi-card">
                        <span class="rps-kpi-label">未来 ${advice.horizonTurns} 轮预计净省</span>
                        <span class="rps-kpi-value ${netCls}" style="font-size:13.5px">${escapeHtml(fmtMoneySigned(advice.horizonNetSaving))}</span>
                        <span class="rps-hint">${escapeHtml(breakSub)}</span>
                    </div>
                </div>
                <div class="rps-hint">
                    评估依据：<code>${escapeHtml(advice.modelLabel)}</code>${advice.isDefaultPricing ? '（未检到本局遥测，按默认单价估）' : ''}
                    · 近期每轮约增 <b>+${fmtK(advice.avgGrowthTokens)}</b> tok
                    ${advice.recentAvgCost !== null ? ` · 近 ${advice.recentTurnsSampled} 轮均耗 <b>${fmtUsd(advice.recentAvgCost)}/轮</b>${advice.recentInputShare !== null ? `（输入占 ${advice.recentInputShare}%）` : ''}` : ''}
                    · 预估草案输出 ~${fmtK(advice.estDraftOutTokens)} tok
                </div>
            </div>
        `;
    }

    async function renderCompactTab() {
        const context = getContext();
        if (!context?.chatId || !Array.isArray(context.chat)) {
            bodyEl.innerHTML = `<div class="rps-section"><div class="rps-hint">请先进入一个角色聊天后再使用大幕压缩 (/compact)。</div></div>`;
            return;
        }

        const cfg = getCompactConfig(context);
        const pending = getPendingDraft(context.chatId);
        const initialStart = pending?.startFloor ?? undefined;
        const initialEnd = pending?.endFloor ?? undefined;
        const advice = computeSmartCompactAdvice(context, {
            keepTailTurns: cfg.keepTailTurns,
            planningHorizonTurns: cfg.planningHorizonTurns,
            forceFullText: cfg.forceFullTextDraft,
            startFloor: initialStart,
            endFloor: initialEnd,
        });
        const range = advice.range;
        const maxFloorIdx = Math.max(0, range.totalFloors - 1);
        const archiveDisplay = pending ? pending.text : cfg.archiveText;
        const lastSnap = cfg.snapshots.length > 0 ? cfg.snapshots[cfg.snapshots.length - 1] : null;
        const hasPendingDraft = Boolean(pending && pending.text !== cfg.archiveText);
        const tokText = `${range.isExactTelemetry ? '' : '~'}${fmtK(range.contextTokens)} tok${range.isExactTelemetry ? ' (实测)' : ' (估算)'}`;

        bodyEl.innerHTML = `
            <div class="rps-section">
                <div class="rps-row" style="justify-content:space-between">
                    <h4>1. 智能压缩划算度评估与归档范围</h4>
                    <span class="rps-hint">
                        当前总占用 <b class="${advice.suggestHint ? 'rps-warn' : 'rps-good'}">${tokText}</b> ·
                        未归档热对话 <b>${range.activeVisibleTurns} 轮</b>（#0~#${maxFloorIdx}，已归档 ${cfg.archivedUpToFloor > 0 ? `#1~#${cfg.archivedUpToFloor}` : '无'}）
                    </span>
                </div>
                <div data-c="adviceCard">${renderAdviceCardHtml(advice)}</div>
                <div class="rps-row" style="gap:16px">
                    <label class="rps-row">
                        <input type="checkbox" data-c="enabled" ${cfg.enabled ? 'checked' : ''} />
                        <span>启用 Turn-0 活态导演档案注入（剧场/聊天模式均可见，享 95%+ 静态缓存）</span>
                    </label>
                    <label class="rps-row">
                        <input type="checkbox" data-c="recallEnabled" ${cfg.recallEnabled ? 'checked' : ''} />
                        <span>允许 AI 按需无痕闪回已归档原楼层（<code>rp-recall</code>）</span>
                    </label>
                    <label class="rps-row" title="默认关闭：直接复用上方已缓存的完整历史 + 轻量楼层坐标锚点表，单次压缩省 ~70% 输入费；仅在极端超长对话怀疑坐标漂移或重读已隐藏楼层时勾选">
                        <input type="checkbox" data-c="forceFullTextDraft" ${cfg.forceFullTextDraft ? 'checked' : ''} />
                        <span>强制附带完整原文（更贵）</span>
                    </label>
                </div>
                <div class="rps-row">
                    <label title="预计接下来本局还会续玩多少轮，用于计算未来 N 轮净省金额与推荐阈值（默认 25 轮）">预期续玩轮数
                        <input type="number" class="text_pole" data-c="planningHorizonTurns" min="5" max="100" step="5" style="width:66px" value="${cfg.planningHorizonTurns}" />
                    </label>
                    <label title="上下文总占用达到该兜底上限且净省为正时也会亮黄提醒（填 0 则纯按智能划算度算法判断）">兜底上限 (k tok)
                        <input type="number" class="text_pole" data-c="warnTokenK" min="0" max="1000" step="10" style="width:74px" value="${cfg.warnTokenK}" />
                    </label>
                    <label>保留尾部热原文轮数
                        <input type="number" class="text_pole" data-c="keepTailTurns" min="0" max="200" style="width:68px" value="${cfg.keepTailTurns}" />
                    </label>
                    <label>归档起始 #
                        <input type="number" class="text_pole" data-c="startFloor" min="1" max="${Math.max(1, maxFloorIdx)}" style="width:72px" value="${advice.startFloor}" />
                    </label>
                    <label>至结束 #
                        <input type="number" class="text_pole" data-c="endFloor" min="1" max="${Math.max(1, maxFloorIdx)}" style="width:72px" value="${advice.endFloor}" />
                    </label>
                    <button type="button" class="menu_button" data-c="btnDraft" ${range.totalFloors <= 1 || isCompactDraftRunning() ? 'disabled' : ''}>
                        ${isCompactDraftRunning() ? '⏳ 正在生成 6 维交接草案…' : '✨ AI 生成本幕 6 维交接草案'}
                    </button>
                </div>
                <div data-c="rangeHint" class="rps-hint">
                    ${range.totalFloors <= 1
                        ? '当前只有 #0 开场白，尚无对话可归档。'
                        : range.hasEnoughTurns
                            ? `归档 <b>#${advice.startFloor} ~ #${advice.endFloor}</b> 预计可释放原文 <b>~${fmtK(advice.estFreedTokens)} tok</b>（保留 #0 开场白 + 尾部 ${range.keepTailTurns} 轮热对话约 ~${fmtK(range.estTailTokens)} tok，结束楼层自动对齐 AI 回复）。`
                            : `当前未归档热对话为 ${range.activeVisibleTurns} 轮（少于设定的保留尾部 ${range.keepTailTurns} 轮）。若需提前压缩，可调小「保留尾部热原文轮数」或手动指定起止楼层。`}
                </div>
            </div>

            <div class="rps-section">
                <div class="rps-row" style="justify-content:space-between">
                    <h4>2. 活态导演档案（6 维状态交接账本 ${hasPendingDraft ? '<span class="rps-warn">· 含未应用新草案</span>' : ''}）</h4>
                    <div class="rps-row">
                        ${hasPendingDraft ? `<button type="button" class="menu_button" data-c="btnDiscardDraft">放弃本次新草案</button>` : ''}
                        <button type="button" class="menu_button" data-c="btnSaveOnly">💾 仅保存档案文本</button>
                        <button type="button" class="menu_button" data-c="btnApply" style="border-color:#7ee787">✅ 确认应用并隐藏 #${advice.startFloor}~#${advice.endFloor}</button>
                        ${lastSnap ? `
                            <button type="button" class="menu_button" data-c="btnRollback" title="恢复上次隐藏的 #${lastSnap.startFloor}~#${lastSnap.endFloor} 楼层并还原上一版档案">
                                ↩️ 撤销上次压缩 (#${lastSnap.startFloor}~#${lastSnap.endFloor})
                            </button>
                        ` : ''}
                    </div>
                </div>
                <textarea data-c="archiveBox" class="text_pole rps-compact-textarea" rows="15" placeholder="点击上方「✨ AI 生成本幕 6 维交接草案」自动基于本幕正文、OOC 协商与 ⭐ 重点楼层增量生成，或直接在此手写/微调档案内容…">${escapeHtml(archiveDisplay)}</textarea>
                <details>
                    <summary class="rps-hint" style="cursor:pointer">查看 / 自定义 6 维压缩提示词结构规范（默认使用你的 6 栏模板）</summary>
                    <div class="rps-modal" style="margin-top:6px">
                        <textarea data-c="tplBox" class="text_pole rps-compact-textarea" rows="9">${escapeHtml(cfg.customTemplate || DEFAULT_COMPACT_TEMPLATE)}</textarea>
                        <div class="rps-row">
                            <button type="button" class="menu_button" data-c="btnSaveTpl">保存自定义规范</button>
                            <button type="button" class="menu_button" data-c="btnResetTpl">恢复默认 6 栏规范</button>
                        </div>
                    </div>
                </details>
            </div>

            <div class="rps-section">
                <div class="rps-row" style="justify-content:space-between">
                    <h4>3. 手动回查原楼层（坐标直取 + 多词 IDF 权重 + ±1 问答窗口）</h4>
                    <label class="rps-row rps-hint">
                        <input type="checkbox" data-c="onlyArchived" ${cfg.archivedUpToFloor >= 1 ? 'checked' : ''} />
                        <span>仅在已归档楼层 (#0~#${cfg.archivedUpToFloor}) 中检索</span>
                    </label>
                </div>
                <div class="rps-row">
                    <input type="text" class="text_pole" data-c="recallInput" style="flex:1" placeholder="输入楼层坐标（如 #17-#19、12-15）或任意多个关键词（如 怀表 赌约 方案3）…" />
                    <button type="button" class="menu_button" data-c="btnRecallSearch">🔍 检索原楼层</button>
                    <button type="button" class="menu_button" data-c="btnCopyRecall" style="display:none">复制召回原文</button>
                </div>
                <div data-c="recallResult" class="rps-recall-box" style="display:none"></div>
            </div>
        `;

        const cq = k => bodyEl.querySelector(`[data-c="${k}"]`);

        function refreshLiveAdviceAndApplyLabel() {
            const s = Math.max(1, Math.trunc(Number(cq('startFloor').value) || 1));
            const e = Math.max(s, Math.trunc(Number(cq('endFloor').value) || s));
            const horizon = Math.max(5, Math.min(100, Math.trunc(Number(cq('planningHorizonTurns').value) || 25)));
            const keepVal = Math.max(0, Math.min(200, Math.trunc(Number(cq('keepTailTurns').value) || 0)));
            const forceFull = Boolean(cq('forceFullTextDraft').checked);

            const liveAdvice = computeSmartCompactAdvice(context, {
                keepTailTurns: keepVal,
                planningHorizonTurns: horizon,
                forceFullText: forceFull,
                startFloor: s,
                endFloor: e,
            });
            const cardEl = cq('adviceCard');
            if (cardEl) cardEl.innerHTML = renderAdviceCardHtml(liveAdvice);

            const btn = cq('btnApply');
            if (btn) {
                const freed = estimateRangeFreedTokens(context, s, e);
                btn.textContent = `✅ 确认应用并隐藏 #${s}~#${e}${freed > 0 ? ` (省~${fmtK(freed)})` : ''}`;
            }
        }
        refreshLiveAdviceAndApplyLabel();

        cq('startFloor').addEventListener('input', refreshLiveAdviceAndApplyLabel);
        cq('endFloor').addEventListener('input', refreshLiveAdviceAndApplyLabel);
        cq('planningHorizonTurns').addEventListener('input', refreshLiveAdviceAndApplyLabel);

        cq('planningHorizonTurns').addEventListener('change', async e => {
            const nextH = Math.max(5, Math.min(100, Math.trunc(Number(e.target.value) || 25)));
            await saveCompactConfig({ planningHorizonTurns: nextH }, context);
            setStatus(`已将预期续玩轮数设为 ${nextH} 轮并更新划算度评估。`);
            refreshLiveAdviceAndApplyLabel();
        });

        cq('forceFullTextDraft').addEventListener('change', async e => {
            const checked = Boolean(e.target.checked);
            await saveCompactConfig({ forceFullTextDraft: checked }, context);
            setStatus(checked
                ? '已勾选「强制附带完整原文」：生成草案时将附带逐楼原文（更费输入费，坐标逐楼贴标）。'
                : '已切换为「热缓存直读 + 坐标锚点表」默认省钱模式（单次压缩可省 ~70% 输入费）。');
            refreshLiveAdviceAndApplyLabel();
        });

        cq('warnTokenK').addEventListener('change', async e => {
            const nextK = Math.max(0, Math.min(1000, Math.trunc(Number(e.target.value) || 0)));
            await saveCompactConfig({ warnTokenK: nextK }, context);
            setStatus(nextK > 0 ? `已将兜底提醒上限设为 ${nextK}k tokens。` : '已关闭兜底上限，纯按智能划算度算法提示。');
            await renderCompactTab();
        });

        cq('enabled').addEventListener('change', async e => {
            await saveCompactConfig({ enabled: e.target.checked }, context);
            window.__catgodPendingCacheRebuild = true;
            setStatus(e.target.checked ? '已启用 Turn-0 活态导演档案注入。' : '已暂停注入活态导演档案。');
        });

        cq('recallEnabled').addEventListener('change', async e => {
            await saveCompactConfig({ recallEnabled: e.target.checked }, context);
            window.__catgodPendingCacheRebuild = true;
            setStatus(e.target.checked ? '已允许 AI 按需无痕闪回已归档楼层。' : '已关闭 AI 自动闪回协议。');
        });

        cq('keepTailTurns').addEventListener('change', async e => {
            const nextKeep = Math.max(0, Math.min(200, Math.trunc(Number(e.target.value) || 0)));
            await saveCompactConfig({ keepTailTurns: nextKeep }, context);
            const nextRange = computeCompactRangeInfo(context, nextKeep);
            cq('startFloor').value = String(nextRange.startFloor);
            cq('endFloor').value = String(nextRange.suggestedEndFloor);
            refreshLiveAdviceAndApplyLabel();
            setStatus(`已更新保留尾部热原文轮数为 ${nextKeep} 轮（建议归档范围 #${nextRange.startFloor}~#${nextRange.suggestedEndFloor}）。`);
        });

        cq('archiveBox').addEventListener('input', e => {
            const s = Math.max(1, Math.trunc(Number(cq('startFloor').value) || 1));
            const end = Math.max(s, Math.trunc(Number(cq('endFloor').value) || s));
            setPendingDraft({ chatId: context.chatId, text: e.target.value, startFloor: s, endFloor: end });
            refreshLiveAdviceAndApplyLabel();
        });

        cq('btnDiscardDraft')?.addEventListener('click', async () => {
            clearPendingDraft(context.chatId);
            setStatus('已放弃未保存的新草案，恢复为当前生效档案。');
            await renderCompactTab();
        });

        cq('btnDraft').addEventListener('click', async () => {
            const sFloor = Math.trunc(Number(cq('startFloor').value));
            const eFloor = Math.trunc(Number(cq('endFloor').value));
            const forceFull = Boolean(cq('forceFullTextDraft').checked);
            const btn = cq('btnDraft');
            btn.disabled = true;
            btn.textContent = '⏳ 正在生成 6 维交接草案…';
            setStatus(`正在基于 #${sFloor}~#${eFloor} 楼生成 6 维状态交接草案（${forceFull ? '完整原文模式' : '复用热缓存 + 轻量坐标锚点表'}，完成后自动清理临时消息并计入本局统计，请稍候）…`);
            try {
                const res = await generateCompactDraft({ startFloor: sFloor, endFloor: eFloor, forceFullText: forceFull });
                const modeLabel = res.mode === 'cache_reuse' ? '热缓存直读 + 锚点表' : '完整原文模式';
                setStatus(`✓ 已生成 #${res.startFloor}~#${res.endFloor} 的 6 维交接草案（${modeLabel}）！请在下方审阅，确认无误后点击「✅ 确认应用并隐藏」。`);
                await renderCompactTab();
                cq('startFloor').value = String(res.startFloor);
                cq('endFloor').value = String(res.endFloor);
                refreshLiveAdviceAndApplyLabel();
            } catch (err) {
                setStatus(`草案生成失败：${err.message}`, true);
                btn.disabled = false;
                btn.textContent = '✨ AI 生成本幕 6 维交接草案';
            }
        });

        cq('btnSaveOnly').addEventListener('click', async () => {
            const text = cq('archiveBox').value.trim();
            try {
                await saveCompactConfig({ archiveText: text }, context);
                clearPendingDraft(context.chatId);
                window.__catgodPendingCacheRebuild = true;
                setStatus('✓ 已保存活态导演档案文本（未修改任何楼层的隐藏状态，下一轮将刷新 Turn-0 缓存基准）。');
                await renderCompactTab();
            } catch (err) {
                setStatus(err.message, true);
            }
        });

        cq('btnApply').addEventListener('click', async () => {
            const text = cq('archiveBox').value.trim();
            if (!text) {
                return setStatus('档案内容为空！请先点击「✨ AI 生成本幕 6 维交接草案」或手动填写档案内容。', true);
            }
            const sFloor = Math.trunc(Number(cq('startFloor').value));
            const eFloor = Math.trunc(Number(cq('endFloor').value));
            const keepVal = Math.trunc(Number(cq('keepTailTurns').value) || 0);
            if (!window.confirm(`确认将下方 6 维活态导演档案写入本局 Turn-0，并隐藏 #${sFloor} ~ #${eFloor} 楼历史原文？（#0 开场白保持可见；随时可一键撤销恢复！）`)) {
                return;
            }
            try {
                await applyCompaction({
                    archiveText: text,
                    startFloor: sFloor,
                    endFloor: eFloor,
                    keepTailTurns: keepVal,
                });
                const afterRange = computeCompactRangeInfo(context);
                toastr.success(`已归档隐藏 #${sFloor}~#${eFloor} 楼，当前保留尾部 ${afterRange.activeVisibleTurns} 轮热对话。`, 'RP Studio');
                setStatus(`✓ 大幕压缩已生效！已隐藏 #${sFloor}~#${eFloor} 楼，下一轮对话将自动更新 Turn-0 缓存基准并继续享受 95%+ 缓存命中。`);
                await renderCompactTab();
            } catch (err) {
                setStatus(err.message, true);
            }
        });

        cq('btnRollback')?.addEventListener('click', async () => {
            if (!lastSnap) return;
            if (!window.confirm(`确认撤销上次压缩，将 #${lastSnap.startFloor} ~ #${lastSnap.endFloor} 楼重新恢复可见并还原上一版档案？`)) {
                return;
            }
            try {
                const res = await rollbackLastCompaction();
                toastr.info(`已恢复 #${res.restoredRange[0]}~#${res.restoredRange[1]} 楼可见并还原上一版档案。`, 'RP Studio');
                setStatus(`✓ 已撤销上次压缩并恢复 #${res.restoredRange[0]}~#${res.restoredRange[1]} 楼。`);
                await renderCompactTab();
            } catch (err) {
                setStatus(err.message, true);
            }
        });

        cq('btnSaveTpl').addEventListener('click', async () => {
            const val = cq('tplBox').value.trim();
            const custom = val === DEFAULT_COMPACT_TEMPLATE.trim() ? '' : val;
            await saveCompactConfig({ customTemplate: custom }, context);
            setStatus(custom ? '✓ 已保存自定义 6 维压缩规范。' : '✓ 当前与默认 6 栏规范一致，已使用默认规范。');
        });

        cq('btnResetTpl').addEventListener('click', async () => {
            cq('tplBox').value = DEFAULT_COMPACT_TEMPLATE;
            await saveCompactConfig({ customTemplate: '' }, context);
            setStatus('✓ 已恢复为默认 6 栏压缩结构规范。');
        });

        async function runManualRecall() {
            const qText = cq('recallInput').value.trim();
            const onlyArch = cq('onlyArchived').checked;
            const resBox = cq('recallResult');
            const copyBtn = cq('btnCopyRecall');
            if (!qText) return setStatus('请先输入要回查的楼层号或关键词。', true);
            try {
                setStatus('正在检索原楼层…');
                const res = await manualRecallSearch({ queryInput: qText, onlyArchived: onlyArch });
                const blocks = res.blocks ?? [];
                resBox.style.display = 'block';
                if (blocks.length === 0) {
                    compactUiState.lastRecallText = '';
                    copyBtn.style.display = 'none';
                    resBox.textContent = `未在 #0~#${res.searched_up_to_floor} 楼找到匹配项（若需搜全部未归档热楼层，可取消勾选右上角「仅在已归档楼层中检索」）。`;
                    setStatus('检索完成，无匹配楼层。');
                    return;
                }
                const formattedBlocks = blocks.map(b => {
                    const header = `━━ 命中区间 ${b.range}（${b.reason}）━━`;
                    const body = (b.floors ?? []).map(f => {
                        const who = f.role === 'user' ? `玩家(${f.name || 'User'})` : `AI(${f.name || 'Char'})`;
                        const star = f.starred ? (f.star_note ? ` ⭐${f.star_note}` : ' ⭐') : '';
                        return `[#${f.floor} ${who}${star}]\n${f.text}`;
                    }).join('\n\n');
                    return `${header}\n${body}`;
                }).join('\n\n');

                compactUiState.lastRecallText = formattedBlocks;
                resBox.textContent = formattedBlocks;
                copyBtn.style.display = 'inline-flex';
                setStatus(`✓ 命中 ${blocks.length} 段区间（${(res.matched_ranges ?? []).join(', ')}，共 ${res.total_chars} 字）。`);
            } catch (err) {
                setStatus(err.message, true);
            }
        }

        cq('btnRecallSearch').addEventListener('click', runManualRecall);
        cq('recallInput').addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                e.preventDefault();
                runManualRecall();
            }
        });
        cq('btnCopyRecall').addEventListener('click', async () => {
            if (!compactUiState.lastRecallText) return;
            try {
                await navigator.clipboard.writeText(compactUiState.lastRecallText);
                setStatus('✓ 已复制召回的原楼层文本到剪贴板。');
            } catch {
                setStatus('剪贴板复制失败，请手动选中复制。', true);
            }
        });
    }

    async function switchTab(tab) {
        activeTab = tab;
        panel.querySelectorAll('.rps-tab-btn').forEach(btn => {
            btn.classList.toggle('rps-tab-active', btn.dataset.tab === tab);
        });
        setStatus('');
        if (tab === 'compact') await renderCompactTab();
        else if (tab === 'workspace') await renderWorkspaceTab();
        else if (tab === 'refs') await renderRefsTab();
        else if (tab === 'usage') await renderUsageTab();
        else renderTelemetryTab();
    }

    panel.querySelectorAll('.rps-tab-btn').forEach(btn => {
        btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    checkHealth();
    await switchTab(activeTab);
    await popup.show();
}
