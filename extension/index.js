import { getContext } from '/scripts/extensions.js';
import { getAgentRuntimeStatus, initAgentLoop, resumePausedTools, setAgentStateListener } from './agent-loop.js';
import { getCompactionRuntimeStatus, initCompaction, onCompactionStateChange } from './compaction.js';
import { initPlayAssist } from './play-assist.js';
import { openStudioModal } from './studio-ui.js';
import { fmtK, fmtUsd, getSessionTelemetrySummary, initTelemetry, onTelemetryUpdate } from './telemetry.js';

const TITLE = 'RP Studio';

function updateComposerBar() {
    const bar = document.getElementById('rps-composer-bar');
    if (!bar) return;

    const context = getContext();
    const hasChat = Boolean(context?.chatId);
    bar.style.display = hasChat ? 'flex' : 'none';
    if (!hasChat) return;

    const stats = getSessionTelemetrySummary();
    const agent = getAgentRuntimeStatus();

    const statsEl = bar.querySelector('[data-rps-bar="stats"]');
    if (statsEl) {
        if (stats.turns === 0 && stats.opsCount === 0) {
            statsEl.textContent = '缓存监控就绪（流式生成后自动显示命中率与思考消耗）';
        } else {
            const hitText = stats.hitRate !== null ? `均命中 ${stats.hitRate}%` : '无缓存数据';
            const warnText = stats.brokenPrefixes > 0 ? ` · ⚠️破前缀 ${stats.brokenPrefixes}次` : '';
            const opsParts = [];
            if (stats.compactCount > 0) opsParts.push(`压缩${stats.compactCount}次`);
            if (stats.recallCount > 0) opsParts.push(`闪回${stats.recallCount}次`);
            const opsText = opsParts.length > 0
                ? `含${opsParts.join('+')} ${fmtUsd(stats.opsCostTotal) || '$0'} · `
                : '';
            statsEl.textContent = `${stats.turns}轮 · ${hitText} · 估 ${fmtUsd(stats.costTotal) || '$0'}（${opsText}省 ${fmtUsd(stats.savedTotal) || '$0'}）${warnText}`;
        }
    }

    const studioBtn = bar.querySelector('[data-rps-bar="studio"]');
    if (studioBtn) {
        if (agent.agentEnabled) {
            const state = agent.runningTools ? `执行中(${agent.stepCount})` : agent.repoId ? `Agent:${agent.repoId}` : 'Agent已开';
            studioBtn.textContent = `RP Studio · ${state}`;
            studioBtn.classList.add('rps-active');
        } else {
            studioBtn.textContent = 'RP Studio';
            studioBtn.classList.remove('rps-active');
        }
    }

    const resumeBtn = bar.querySelector('[data-rps-bar="resume"]');
    if (resumeBtn) {
        resumeBtn.style.display = agent.hasPausedBatch ? 'inline-flex' : 'none';
    }

    const compactBtn = bar.querySelector('[data-rps-bar="compact"]');
    if (compactBtn) {
        const comp = getCompactionRuntimeStatus(context);
        const advice = comp.advice;
        compactBtn.classList.remove('rps-active', 'rps-watch-btn', 'rps-warn-btn', 'rps-strong-btn');
        if (comp.isGeneratingDraft) {
            compactBtn.textContent = '压缩生成中…';
            compactBtn.title = '正在生成 6 维活态导演档案草案…';
            compactBtn.classList.add('rps-active');
        } else if (comp.isRecalling) {
            compactBtn.textContent = '无痕闪回中…';
            compactBtn.title = '正在按需调取已归档原楼层…';
            compactBtn.classList.add('rps-active');
        } else {
            compactBtn.textContent = advice.barLabel;
            compactBtn.title = advice.barTooltip;
            if (advice.level === 'strong') compactBtn.classList.add('rps-strong-btn');
            else if (advice.level === 'recommended') compactBtn.classList.add('rps-warn-btn');
            else if (advice.level === 'watch') compactBtn.classList.add('rps-watch-btn');
        }
    }
}

function mountComposerBar() {
    if (document.getElementById('rps-composer-bar')) return;
    const form = document.getElementById('send_form');
    if (!form) return;

    const bar = document.createElement('div');
    bar.id = 'rps-composer-bar';
    bar.innerHTML = `
        <div class="rps-bar-group">
            <span data-rps-bar="stats" class="rps-hint">缓存监控就绪</span>
        </div>
        <div class="rps-bar-group">
            <button type="button" class="rps-mini-btn rps-active" data-rps-bar="resume" style="display:none">继续执行工具</button>
            <button type="button" class="rps-mini-btn" data-rps-bar="compact" title="大幕结案压缩 (/compact)、6 维活态导演档案与已归档原楼层回查">大幕压缩</button>
            <button type="button" class="rps-mini-btn" data-rps-bar="usage" title="查看各时段全局 Token 与费用账单">用量账单</button>
            <button type="button" class="rps-mini-btn" data-rps-bar="studio" title="打开 RP Studio（工作区、Git Diff、参考库、缓存统计）">RP Studio</button>
        </div>
    `;

    bar.querySelector('[data-rps-bar="compact"]').addEventListener('click', () => {
        openStudioModal('compact').catch(e => toastr.error(e.message, TITLE));
    });

    bar.querySelector('[data-rps-bar="usage"]').addEventListener('click', () => {
        openStudioModal('usage').catch(e => toastr.error(e.message, TITLE));
    });
    bar.querySelector('[data-rps-bar="studio"]').addEventListener('click', () => {
        openStudioModal('workspace').catch(e => toastr.error(e.message, TITLE));
    });
    bar.querySelector('[data-rps-bar="resume"]').addEventListener('click', () => {
        resumePausedTools().catch(e => toastr.error(e.message, TITLE));
    });

    form.before(bar);
    updateComposerBar();
}

function mountWandButton() {
    if (document.getElementById('rps-wand-open')) return;
    const button = document.createElement('div');
    button.id = 'rps-wand-open';
    button.className = 'list-group-item flex-container flexGap5';
    button.tabIndex = 0;
    button.setAttribute('role', 'button');
    button.innerHTML = '<i class="fa-fw fa-solid fa-wand-magic-sparkles extensionsMenuExtensionButton"></i><span>RP Studio（制卡/缓存）</span>';
    button.addEventListener('click', () => openStudioModal('workspace').catch(e => toastr.error(e.message, TITLE)));
    button.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            button.click();
        }
    });
    const anchor = document.getElementById('card-workbench-open') ?? document.getElementById('attach_file_wand_container');
    anchor?.after(button);
}

export function init() {
    initTelemetry();
    initPlayAssist();
    initCompaction();
    initAgentLoop();
    onTelemetryUpdate(updateComposerBar);
    onCompactionStateChange(updateComposerBar);
    setAgentStateListener(updateComposerBar);
    mountWandButton();
    mountComposerBar();

    const { eventSource, eventTypes } = getContext();
    eventSource.on(eventTypes.CHAT_CHANGED, () => setTimeout(updateComposerBar, 160));
    eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, () => setTimeout(updateComposerBar, 80));
    eventSource.on(eventTypes.USER_MESSAGE_RENDERED, () => setTimeout(updateComposerBar, 80));
    eventSource.on(eventTypes.MESSAGE_DELETED, () => setTimeout(updateComposerBar, 80));

    // Refresh idle-gap cache temperature & smart compaction advice every 60s and when returning to the tab
    window.setInterval(() => {
        if (document.visibilityState !== 'hidden') updateComposerBar();
    }, 60000);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') updateComposerBar();
    });
}
