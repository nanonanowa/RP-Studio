import { addOneMessage, deleteMessage, Generate, isGenerating, saveChatConditional } from '/script.js';
import { hideChatMessageRange } from '/scripts/chats.js';
import { getContext } from '/scripts/extensions.js';
import { getMessageTimeStamp } from '/scripts/RossAscends-mods.js';
import { bridgeApi } from './api.js';
import {
    appendSessionOpTelemetry,
    fmtK,
    fmtUsd,
    getModelPricing,
    getSessionOpsTelemetry,
    getSessionTelemetryTimeline,
} from './telemetry.js';

const META_KEY = 'rp_studio_compact';
const DEFAULT_KEEP_TAIL_TURNS = 15;
const DEFAULT_WARN_TOKEN_K = 120; // 120k prompt tokens soft ceiling fallback (0 = pure economics)
const DEFAULT_PLANNING_HORIZON = 25; // Default expected remaining turns in current arc
const MIN_FREED_TOKENS_FOR_HINT = 15000; // Only suggest when net context reduction is meaningful
const EST_TOKENS_PER_CHAR = 0.68;
const EST_PRESET_BASE_TOKENS = 18000;
const MAX_SNAPSHOTS = 10;

const THINK_STRIP_RE = /<(?:think_nya|report_nya|think)(?:\s[^>]*)?~?>[\s\S]*?<\/(?:think_nya|report_nya|think)~?>/gi;
const PREVIEW_STRIP_RE = /<details\b[^>]*>\s*<summary\b[^>]*>[^<]*(?:小猫之神的思考|摘要|剧情小总结)[^<]*<\/summary>[\s\S]*?<\/details>|<(?:options|summary)\b[^>]*>[\s\S]*?<\/(?:options|summary)>|<\/?(?:game|comment|details|summary|blockquote|div|span|p|br)\b[^>]*>/gi;
const COMPACT_FENCE_RE = /```rp-compact[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/i;
const RECALL_FENCE_RE = /```rp-recall[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/i;
const CATGOD_HIST_END_RE = /<<<\|\s*catgodml\s*\|\s*historyEnd\s*>>>/i;

export const DEFAULT_COMPACT_TEMPLATE = [
    '【世界观基线、OOC 协商共识与 Taste 约束】（长期常驻，只做冲突覆写与增量合并，严禁抽象稀释）',
    '本局定调的世界观规则（如公序良俗尺度、魔法/科技底层逻辑）、主角与配角自由定制的人设边界（含明确删掉的设定）、用户中途确认的剧情方向/保留的延后方案（如“方案 3 留到后续触发”）、文风节奏偏好与具体点名的雷点反例。',
    '【主角当前身体、穿戴与生效机制快照】（每次 compact 覆写为最新实时状态）',
    '当前时间/地点/在场人物、衣着与封装完整度（逐层由内到外）、身体改造/生理与魔力状态、当前生效中的全部器物规则/参数/档位/操作方向。',
    '【关键道具、契约与规则账本】（合并原 3、4 两项，消除重复与割裂）',
    '按条目记录：物品或约定名 → 当前持有者/藏匿位置 → 绑定条件、生效规则、时限与违约后果（已失效或归还的及时销项）。',
    '【角色表里状态、隐性动机与信息差边界】（强化信息差防剧透！）',
    '逐个核心角色列出：表面态度与日常人设 / 隐藏动机、真实盘算与心理防线变化 / 信息差边界（明确写清谁知道什么、谁绝不知道什么，严禁越界剧透）。',
    '【长线暗线与未决伏笔】（动态账本，自动销项）',
    '仅保留尚未回收的悬念、矛盾点、外部变数与玩家要求留权的全局大开关（如记忆恢复、身份揭穿、暗线爆发点）；已揭晓的自动销项并归入年表。',
    '【分幕剧情年表】（分层滚动）',
    '早期大幕浓缩为每幕 100~150 字核心脉络，本幕追加 300~500 字具体事件链（只记硬事实、关键对话与因果转折，不写抽象套话）。',
].join('\n');

let isGeneratingDraft = false;
let isRecalling = false;
let recallPassCount = 0;
let stoppedByUser = false;
let oneShotRecallAppendix = '';
let oneShotRecallChatId = null;
let pendingDraftState = null; // { chatId, text, startFloor, endFloor, mode }
const handledRecallReplies = new WeakSet();
const listeners = new Set();

export function getPendingDraft(chatId = getContext()?.chatId) {
    if (!chatId || !pendingDraftState || pendingDraftState.chatId !== chatId) return null;
    return pendingDraftState;
}

export function setPendingDraft({ chatId = getContext()?.chatId, text, startFloor = null, endFloor = null, mode = null } = {}) {
    if (!chatId) return;
    pendingDraftState = {
        chatId,
        text: String(text ?? ''),
        startFloor,
        endFloor,
        mode,
    };
    notifyCompactionState();
}

export function clearPendingDraft(chatId = null) {
    if (!pendingDraftState) return;
    if (chatId && pendingDraftState.chatId !== chatId) return;
    pendingDraftState = null;
    notifyCompactionState();
}

export function onCompactionStateChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function notifyCompactionState() {
    for (const fn of listeners) {
        try { fn(); } catch (err) { console.warn('[rp-studio] compaction listener error:', err); }
    }
}

export function isCompactDraftRunning() {
    return isGeneratingDraft;
}

function clampKeepTailTurns(val) {
    const n = Math.trunc(Number(val));
    if (!Number.isFinite(n) || n < 0) return DEFAULT_KEEP_TAIL_TURNS;
    return Math.min(200, n);
}

function clampWarnTokenK(val) {
    const n = Math.trunc(Number(val));
    if (!Number.isFinite(n) || n < 0) return DEFAULT_WARN_TOKEN_K;
    return Math.min(1000, n); // 0 = disable soft ceiling fallback
}

function clampPlanningHorizon(val) {
    const n = Math.trunc(Number(val));
    if (!Number.isFinite(n) || n < 5) return DEFAULT_PLANNING_HORIZON;
    return Math.min(100, n);
}

export function getCompactConfig(context = getContext()) {
    const raw = context?.chatMetadata?.[META_KEY];
    return {
        enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : true,
        archiveText: typeof raw?.archiveText === 'string' ? raw.archiveText : '',
        archivedUpToFloor: Number.isInteger(raw?.archivedUpToFloor) && raw.archivedUpToFloor >= 0 ? raw.archivedUpToFloor : 0,
        keepTailTurns: raw?.keepTailTurns !== undefined ? clampKeepTailTurns(raw.keepTailTurns) : DEFAULT_KEEP_TAIL_TURNS,
        warnTokenK: raw?.warnTokenK !== undefined ? clampWarnTokenK(raw.warnTokenK) : DEFAULT_WARN_TOKEN_K,
        planningHorizonTurns: raw?.planningHorizonTurns !== undefined ? clampPlanningHorizon(raw.planningHorizonTurns) : DEFAULT_PLANNING_HORIZON,
        forceFullTextDraft: Boolean(raw?.forceFullTextDraft),
        recallEnabled: raw?.recallEnabled !== undefined ? Boolean(raw.recallEnabled) : true,
        customTemplate: typeof raw?.customTemplate === 'string' ? raw.customTemplate : '',
        lastCompactedAt: typeof raw?.lastCompactedAt === 'string' ? raw.lastCompactedAt : '',
        compactionCount: Number.isInteger(raw?.compactionCount) ? raw.compactionCount : 0,
        snapshots: Array.isArray(raw?.snapshots) ? raw.snapshots : [],
    };
}

export async function saveCompactConfig(partial, context = getContext()) {
    if (!context?.chatMetadata) throw new Error('当前没有打开的聊天。');
    const prev = getCompactConfig(context);
    const next = {
        ...prev,
        ...partial,
    };
    next.keepTailTurns = clampKeepTailTurns(next.keepTailTurns);
    next.warnTokenK = clampWarnTokenK(next.warnTokenK);
    next.planningHorizonTurns = clampPlanningHorizon(next.planningHorizonTurns);
    next.forceFullTextDraft = Boolean(next.forceFullTextDraft);
    if (Array.isArray(next.snapshots) && next.snapshots.length > MAX_SNAPSHOTS) {
        next.snapshots = next.snapshots.slice(-MAX_SNAPSHOTS);
    }
    context.chatMetadata[META_KEY] = next;
    context.chatMetadata.tainted = true;
    await context.saveMetadata();
    notifyCompactionState();
    return next;
}

/**
 * Mirrors CatGod Stage 1 oracleState precedence so we accurately detect Chat Mode vs Theater Mode.
 */
export function isCatGodChatMode(context = getContext()) {
    try {
        const winState = window.CatGodOracle?.state;
        if (winState && typeof winState === 'object') {
            return winState.mode === 'chat';
        }
        const rawLocal = JSON.parse(window.localStorage.getItem('CatGod_Oracle_State') || 'null');
        const rawMeta = context?.chatMetadata?.catgod_oracle?.oracleState || null;
        const activeRaw = rawLocal && (!rawMeta || Number(rawLocal.updatedAt || 0) >= Number(rawMeta.updatedAt || 0))
            ? rawLocal
            : rawMeta;
        return activeRaw?.mode === 'chat';
    } catch {
        return false;
    }
}

function switchCatGodToChatModeTemporarily(context) {
    const stateBackup = {
        hadWinState: false,
        prevWinMode: undefined,
        hadLocal: false,
        prevLocalRaw: null,
        hadMeta: false,
        prevMetaMode: undefined,
    };

    try {
        if (window.CatGodOracle?.state && typeof window.CatGodOracle.state === 'object') {
            stateBackup.hadWinState = true;
            stateBackup.prevWinMode = window.CatGodOracle.state.mode;
            window.CatGodOracle.state.mode = 'chat';
        }
    } catch {}

    try {
        const prevLocalRaw = window.localStorage.getItem('CatGod_Oracle_State');
        if (prevLocalRaw !== null) {
            stateBackup.hadLocal = true;
            stateBackup.prevLocalRaw = prevLocalRaw;
            const parsed = JSON.parse(prevLocalRaw);
            if (parsed && typeof parsed === 'object') {
                parsed.mode = 'chat';
                parsed.updatedAt = Date.now();
                window.localStorage.setItem('CatGod_Oracle_State', JSON.stringify(parsed));
            }
        }
    } catch {}

    try {
        const metaOracle = context?.chatMetadata?.catgod_oracle?.oracleState;
        if (metaOracle && typeof metaOracle === 'object') {
            stateBackup.hadMeta = true;
            stateBackup.prevMetaMode = metaOracle.mode;
            metaOracle.mode = 'chat';
        }
    } catch {}

    return () => {
        try {
            if (stateBackup.hadWinState && window.CatGodOracle?.state) {
                window.CatGodOracle.state.mode = stateBackup.prevWinMode;
            }
        } catch {}
        try {
            if (stateBackup.hadLocal && stateBackup.prevLocalRaw !== null) {
                window.localStorage.setItem('CatGod_Oracle_State', stateBackup.prevLocalRaw);
            }
        } catch {}
        try {
            if (stateBackup.hadMeta && context?.chatMetadata?.catgod_oracle?.oracleState) {
                context.chatMetadata.catgod_oracle.oracleState.mode = stateBackup.prevMetaMode;
            }
        } catch {}
    };
}

function estimateMessageProseTokens(msg) {
    if (!msg) return 0;
    const clean = String(msg.mes ?? '').replace(THINK_STRIP_RE, '').trim();
    if (!clean) return 0;
    return Math.round(clean.length * EST_TOKENS_PER_CHAR) + 12;
}

/**
 * Estimates current active context tokens:
 * - Prefers exact `usageMetadata.promptTokens` from the latest AI reply's `rp_telemetry`;
 * - If a `/compact` or rollback occurred AFTER that telemetry timestamp, adjusts immediately by the delta of newly hidden floors;
 * - Falls back to character-based token estimate if the chat has no streaming telemetry yet.
 */
function estimateCurrentContextTokens(chat, cfg) {
    let latestTel = null;
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (!m || m.is_user) continue;
        const t = m.swipe_info?.[m.swipe_id]?.extra?.rp_telemetry ?? m.extra?.rp_telemetry;
        if (t?.usage?.promptTokens > 0) {
            latestTel = t;
            break;
        }
    }

    let visibleHistoryTokens = 0;
    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        visibleHistoryTokens += estimateMessageProseTokens(m);
    }
    const archiveTokens = cfg.enabled && cfg.archiveText
        ? Math.round(cfg.archiveText.length * EST_TOKENS_PER_CHAR) + 180
        : 0;

    if (latestTel) {
        const compactedMs = cfg.lastCompactedAt ? Date.parse(cfg.lastCompactedAt) : 0;
        const telMs = Number(latestTel.ts) || 0;
        const lastSnap = cfg.snapshots.length > 0 ? cfg.snapshots[cfg.snapshots.length - 1] : null;

        if (compactedMs > 0 && telMs > 0 && compactedMs > telMs && lastSnap) {
            let newlyHiddenTok = 0;
            for (let i = lastSnap.startFloor; i <= Math.min(chat.length - 1, lastSnap.endFloor); i++) {
                const wasHiddenBefore = Boolean(lastSnap.prevHiddenStates?.[i - lastSnap.startFloor]);
                if (!wasHiddenBefore && chat[i]?.is_system) {
                    newlyHiddenTok += estimateMessageProseTokens(chat[i]);
                }
            }
            const prevArchTok = lastSnap.prevArchiveText
                ? Math.round(lastSnap.prevArchiveText.length * EST_TOKENS_PER_CHAR)
                : 0;
            const adjusted = Math.max(
                visibleHistoryTokens + archiveTokens + 4000,
                latestTel.usage.promptTokens - newlyHiddenTok + (archiveTokens - prevArchTok),
            );
            return {
                contextTokens: Math.round(adjusted),
                isExactTelemetry: false,
                visibleHistoryTokens,
                archiveTokens,
            };
        }

        return {
            contextTokens: latestTel.usage.promptTokens,
            isExactTelemetry: true,
            visibleHistoryTokens,
            archiveTokens,
        };
    }

    return {
        contextTokens: chat.length > 0 ? EST_PRESET_BASE_TOKENS + archiveTokens + visibleHistoryTokens : 0,
        isExactTelemetry: false,
        visibleHistoryTokens,
        archiveTokens,
    };
}

/**
 * Computes active visible turns, live context token occupancy, estimated tokens freed by compacting,
 * suggested `[startFloor, endFloor]` compaction range, and token-based gentle reminder state.
 * `#0` (opening scene) is ALWAYS preserved unhidden (`startFloor >= 1`),
 * and `endFloor` snaps to an AI reply so `endFloor + 1` is a User message (`AI -> User` intact).
 */
export function computeCompactRangeInfo(context = getContext(), keepTailTurnsOverride = undefined) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    const cfg = getCompactConfig(context);
    const keepTailTurns = keepTailTurnsOverride !== undefined
        ? clampKeepTailTurns(keepTailTurnsOverride)
        : cfg.keepTailTurns;

    let activeVisibleTurns = 0;
    let activeVisibleFloors = 0;
    for (let i = 1; i < chat.length; i++) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        activeVisibleFloors++;
        if (m.is_user && !m.extra?.rp_tool_result) {
            activeVisibleTurns++;
        }
    }

    const maxIdx = Math.max(0, chat.length - 1);
    const startFloor = Math.min(Math.max(1, (cfg.archivedUpToFloor || 0) + 1), Math.max(1, maxIdx));

    // Walk backward from the tail to preserve `keepTailTurns` visible User turns
    let firstKeptUserFloor = chat.length;
    if (keepTailTurns > 0) {
        let seenTurns = 0;
        for (let i = chat.length - 1; i >= startFloor; i--) {
            const m = chat[i];
            if (!m || m.is_system) continue;
            if (m.is_user && !m.extra?.rp_tool_result) {
                seenTurns++;
                firstKeptUserFloor = i;
                if (seenTurns >= keepTailTurns) break;
            }
        }
        if (seenTurns < keepTailTurns) {
            firstKeptUserFloor = startFloor; // Not enough turns to satisfy keepTailTurns
        }
    }

    let suggestedEndFloor = firstKeptUserFloor - 1;
    // Snap `suggestedEndFloor` to an AI floor so `#(suggestedEndFloor + 1)` starts on a User message
    while (suggestedEndFloor >= startFloor && chat[suggestedEndFloor]?.is_user) {
        suggestedEndFloor--;
    }

    const hasEnoughTurns = chat.length > 1 && suggestedEndFloor >= startFloor;

    // Fallback endFloor for manual early compaction (keep last 1 user turn if possible, else tail AI floor)
    let fallbackEndFloor = maxIdx;
    for (let i = chat.length - 1; i > startFloor; i--) {
        if (chat[i]?.is_user && !chat[i]?.is_system) {
            fallbackEndFloor = i - 1;
            break;
        }
    }
    while (fallbackEndFloor > startFloor && chat[fallbackEndFloor]?.is_user) {
        fallbackEndFloor--;
    }
    fallbackEndFloor = Math.max(startFloor, Math.min(maxIdx, fallbackEndFloor));

    const effectiveEndFloor = hasEnoughTurns ? suggestedEndFloor : fallbackEndFloor;

    let estFreedTokens = 0;
    if (chat.length > 1 && effectiveEndFloor >= startFloor) {
        for (let i = startFloor; i <= effectiveEndFloor; i++) {
            const m = chat[i];
            if (!m || m.is_system) continue;
            estFreedTokens += estimateMessageProseTokens(m);
        }
    }

    let estTailTokens = 0;
    for (let i = Math.max(1, effectiveEndFloor + 1); i < chat.length; i++) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        estTailTokens += estimateMessageProseTokens(m);
    }

    const tokInfo = estimateCurrentContextTokens(chat, cfg);
    const thresholdTokens = cfg.warnTokenK > 0 ? cfg.warnTokenK * 1000 : Infinity;
    const suggestHint = Boolean(
        cfg.warnTokenK > 0 &&
        hasEnoughTurns &&
        tokInfo.contextTokens >= thresholdTokens &&
        estFreedTokens >= MIN_FREED_TOKENS_FOR_HINT
    );

    return {
        totalFloors: chat.length,
        archivedUpToFloor: cfg.archivedUpToFloor,
        keepTailTurns,
        warnTokenK: cfg.warnTokenK,
        activeVisibleTurns,
        activeVisibleFloors,
        contextTokens: tokInfo.contextTokens,
        isExactTelemetry: tokInfo.isExactTelemetry,
        archiveTokens: tokInfo.archiveTokens,
        estFreedTokens,
        estTailTokens,
        suggestHint,
        startFloor,
        suggestedEndFloor: effectiveEndFloor,
        hasEnoughTurns,
    };
}

export function estimateRangeFreedTokens(context = getContext(), startFloor, endFloor) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    const s = Math.max(1, Math.trunc(Number(startFloor) || 1));
    const e = Math.min(chat.length - 1, Math.trunc(Number(endFloor) || 0));
    if (e < s) return 0;
    let sum = 0;
    for (let i = s; i <= e; i++) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        sum += estimateMessageProseTokens(m);
    }
    return sum;
}

function estimateColdProbFromIdleMin(idleMin) {
    if (!Number.isFinite(idleMin) || idleMin <= 0) return 0.06;
    if (idleMin < 5) return 0.06;
    if (idleMin < 15) return 0.06 + ((idleMin - 5) / 10) * 0.10;
    if (idleMin < 40) return 0.16 + ((idleMin - 15) / 25) * 0.39;
    if (idleMin < 65) return 0.55 + ((idleMin - 40) / 25) * 0.37;
    return 0.95;
}

function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function fmtIdleDuration(idleMin) {
    if (!Number.isFinite(idleMin) || idleMin < 1) return '<1分钟';
    if (idleMin < 60) return `${Math.round(idleMin)}分钟`;
    const h = Math.floor(idleMin / 60);
    const m = Math.round(idleMin % 60);
    return m > 0 ? `${h}小时${m}分` : `${h}小时`;
}

function countVisibleFloorsInRange(chat, startFloor, endFloor) {
    const s = Math.max(1, Math.trunc(Number(startFloor) || 1));
    const e = Math.min(chat.length - 1, Math.trunc(Number(endFloor) || 0));
    if (e < s) return 0;
    let count = 0;
    for (let i = s; i <= e; i++) {
        const m = chat[i];
        if (!m || m.is_system || m.extra?.rp_tool_result) continue;
        count++;
    }
    return count;
}

/**
 * Economic Smart Compaction Advisor for RP Studio `/compact`.
 * Combines live context size, net freed tokens, active model pricing, recent per-turn token growth
 * and empirical exogenous cold-miss rate, live idle gap / cache temperature, past compact overhead,
 * and pending draft state to evaluate whether compacting right now is cost-effective.
 */
export function computeSmartCompactAdvice(context = getContext(), overrides = {}) {
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    const cfg = getCompactConfig(context);
    const keepTailTurns = overrides.keepTailTurns !== undefined
        ? clampKeepTailTurns(overrides.keepTailTurns)
        : cfg.keepTailTurns;
    const horizonTurns = overrides.planningHorizonTurns !== undefined
        ? clampPlanningHorizon(overrides.planningHorizonTurns)
        : cfg.planningHorizonTurns;
    const forceFullText = overrides.forceFullText !== undefined
        ? Boolean(overrides.forceFullText)
        : cfg.forceFullTextDraft;
    const nowMs = Number.isFinite(overrides.nowMs) ? overrides.nowMs : Date.now();

    const range = computeCompactRangeInfo(context, keepTailTurns);
    const maxIdx = Math.max(0, chat.length - 1);
    const startFloor = overrides.startFloor !== undefined
        ? Math.max(1, Math.min(Math.max(1, maxIdx), Math.trunc(Number(overrides.startFloor) || 1)))
        : range.startFloor;
    const endFloor = overrides.endFloor !== undefined
        ? Math.max(startFloor, Math.min(Math.max(startFloor, maxIdx), Math.trunc(Number(overrides.endFloor) || startFloor)))
        : range.suggestedEndFloor;
    const isCustomRange = overrides.startFloor !== undefined || overrides.endFloor !== undefined;
    const estFreedTokens = isCustomRange
        ? estimateRangeFreedTokens(context, startFloor, endFloor)
        : range.estFreedTokens;
    const visibleFloorsInRange = countVisibleFloorsInRange(chat, startFloor, endFloor);

    const pending = getPendingDraft(context?.chatId);
    const hasPendingDraft = overrides.hasPendingDraft !== undefined
        ? Boolean(overrides.hasPendingDraft)
        : Boolean(pending && pending.text.trim() && pending.text.trim() !== cfg.archiveText.trim());

    const maxCtx = Number(context?.maxContext) || 0;
    const willUseFullText = Boolean(
        forceFullText ||
        visibleFloorsInRange === 0 ||
        (maxCtx > 0 && range.contextTokens > maxCtx - 8000)
    );

    // Estimate new archive size and net context reduction
    const prevArch = range.archiveTokens;
    const estNewArchiveTokens = estFreedTokens > 0
        ? (prevArch === 0
            ? Math.round(Math.min(5000, Math.max(1800, estFreedTokens * 0.045)))
            : Math.round(Math.min(6500, Math.max(2000, prevArch * 0.85 + estFreedTokens * 0.03 + 400))))
        : prevArch;
    const netFreedTokens = Math.max(0, estFreedTokens - Math.max(0, estNewArchiveTokens - prevArch));
    const postContextTokens = Math.max(8000, range.contextTokens - netFreedTokens);

    // Inspect session telemetry for active model, recent growth, recent spend, and empirical cold-miss rate
    const rows = getSessionTelemetryTimeline(context);
    const ops = getSessionOpsTelemetry(context);

    let activeModel = '';
    for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].model) {
            activeModel = rows[i].model;
            break;
        }
    }
    const matchedPricing = getModelPricing(activeModel);
    const pricing = matchedPricing ?? getModelPricing('gemini-4-neon');
    const isDefaultPricing = !matchedPricing;
    const pIn = pricing.input / 1e6;
    const pCache = pricing.cached / 1e6;
    const pOut = pricing.output / 1e6;
    const priceScale = Math.max(0.1, pricing.input / 3.0);

    const recentRows = rows.slice(-12);
    const positiveDeltas = recentRows
        .map(r => r.promptDelta)
        .filter(d => Number.isFinite(d) && d > 100 && d < 30000);
    const avgGrowthTokens = Math.round(median(positiveDeltas) ?? 2500);

    const last10 = rows.slice(-10);
    const recentAvgCost = last10.length > 0
        ? last10.reduce((sum, r) => sum + (r.costTotal || 0), 0) / last10.length
        : null;
    const recentInputCostSum = last10.reduce((sum, r) => sum + (r.inputCost || 0) + (r.cachedCost || 0), 0);
    const recentTotalCostSum = last10.reduce((sum, r) => sum + (r.costTotal || 0), 0);
    const recentInputShare = recentTotalCostSum > 0 ? Math.round((recentInputCostSum / recentTotalCostSum) * 100) : null;
    const recentAvgThought = last10.length > 0
        ? Math.round(last10.reduce((sum, r) => sum + (r.thoughtTokens || 0), 0) / last10.length)
        : 0;

    // Empirical Bayes exogenous cold-miss rate (prior Beta(2, 20) ≈ 9.1%, plus 0.5x recency boost on last 8 valid turns)
    const validCacheRows = rows.filter(r =>
        r.hitPct !== null &&
        (r.causeKey === 'ok' || r.causeKey === 'partial' || r.causeKey === 'idle_timeout' || r.causeKey === 'server_miss')
    );
    const nAll = validCacheRows.length;
    const mAll = validCacheRows.filter(r => r.hitPct < 15).length;
    const recentValid = validCacheRows.slice(-8);
    const nRec = recentValid.length;
    const mRec = recentValid.filter(r => r.hitPct < 15).length;
    const pColdBase = Math.min(0.40, Math.max(0.04, (2.0 + mAll + 0.5 * mRec) / (22.0 + nAll + 0.5 * nRec)));

    // Live idle gap & cache temperature since latest AI reply
    let lastTs = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].ts) {
            lastTs = rows[i].ts;
            break;
        }
    }
    const idleMin = lastTs > 0 ? Math.max(0, (nowMs - lastTs) / 60000) : 0;
    const qNow = lastTs > 0 ? estimateColdProbFromIdleMin(idleMin) : 0.06;
    const cacheTemp = qNow >= 0.60 ? 'cold' : qNow >= 0.20 ? 'cooling' : 'warm';
    const cacheTempLabel = cacheTemp === 'cold'
        ? `大概率已冷 (${fmtIdleDuration(idleMin)}未用 · 估冷${Math.round(qNow * 100)}%)`
        : cacheTemp === 'cooling'
            ? `衰减中 (${fmtIdleDuration(idleMin)}未用 · 估冷${Math.round(qNow * 100)}%)`
            : lastTs > 0
                ? `缓存热 (${fmtIdleDuration(idleMin)}前)`
                : '缓存热 (暂无时间戳)';

    // If user is returning after a long break (>=40m), factor this observed multi-session break into ongoing pColdEff
    const pColdEff = idleMin >= 40
        ? Math.min(0.40, Math.max(0.04, (2.0 + mAll + 0.5 * mRec + 1.0) / (22.0 + nAll + 0.5 * nRec + 1.0)))
        : pColdBase;

    // Estimate compaction draft output + thinking tokens (calibrated from past real compact ops when available)
    const pastCompactOuts = ops
        .filter(o => o.kind === 'compact' && o.usage && (o.usage.outputTokens + o.usage.thoughtTokens) > 500)
        .map(o => (o.usage.outputTokens || 0) + (o.usage.thoughtTokens || 0));
    const heuristicDraftOut = Math.round(Math.min(10000, Math.max(5000, estNewArchiveTokens * 1.55 + recentAvgThought)));
    const estDraftOutTokens = pastCompactOuts.length > 0
        ? Math.round((pastCompactOuts.reduce((a, b) => a + b, 0) + heuristicDraftOut) / (pastCompactOuts.length + 1))
        : heuristicDraftOut;

    const estDraftTailTokens = willUseFullText
        ? 1400 + prevArch + estFreedTokens
        : 1400 + Math.max(2, visibleFloorsInRange) * 28 + prevArch;

    const pNow = (1 - qNow) * pCache + qNow * pIn;
    const pBar = (1 - pColdEff) * pCache + pColdEff * pIn;

    const draftCostWarm = range.contextTokens * pCache + estDraftTailTokens * pIn + estDraftOutTokens * pOut;
    const draftCostCold = range.contextTokens * pIn + estDraftTailTokens * pIn + estDraftOutTokens * pOut;
    const draftCostNow = hasPendingDraft
        ? 0
        : (range.contextTokens * pNow + estDraftTailTokens * pIn + estDraftOutTokens * pOut);
    const rebuildCost = postContextTokens * pIn;

    // Exact Turn-1 upfront net investment:
    // - Pending draft: rebuildCost - contextTokens * pNow (negative = instant profit when cold!)
    // - Fresh draft: (contextTokens * pNow + tail + out + rebuildCost) - contextTokens * pNow = tail + out + rebuildCost
    const upfrontNetCost = hasPendingDraft
        ? rebuildCost - range.contextTokens * pNow
        : (estDraftTailTokens * pIn + estDraftOutTokens * pOut + rebuildCost);

    const savingPerTurn = netFreedTokens * pBar;
    const breakEvenTurns = netFreedTokens < 8000
        ? Infinity
        : upfrontNetCost <= 0
            ? 0
            : savingPerTurn > 0
                ? 1 + upfrontNetCost / savingPerTurn
                : Infinity;

    const horizonNetSaving = Math.max(0, horizonTurns - 1) * savingPerTurn - upfrontNetCost;
    // If compacting NOW while warm and then taking a break (>1h), first turn back avoids full-C cold rebuild:
    const breakReturnBonus = netFreedTokens * pIn - draftCostWarm;
    // Duplicate-text savings achieved by Cache-Reuse Anchor Mode (for transparency):
    const savedByCacheReuse = willUseFullText ? 0 : estFreedTokens * pIn;

    const canCompactRange = chat.length > 1 && (isCustomRange ? estFreedTokens > 0 : range.hasEnoughTurns);
    let turnsUntilWorth = null;
    if (savingPerTurn >= 0 && Number.isFinite(upfrontNetCost) && upfrontNetCost > 0) {
        const targetNetFreed = upfrontNetCost / (11 * pBar);
        const deficit = Math.max(0, targetNetFreed - netFreedTokens);
        if (deficit > 0) {
            turnsUntilWorth = Math.max(1, Math.ceil(deficit / Math.max(800, avgGrowthTokens)));
        }
    }

    const ceilingTokens = cfg.warnTokenK > 0 ? cfg.warnTokenK * 1000 : Infinity;
    const hitSoftCeiling = range.contextTokens >= ceilingTokens;
    const hitHardCeiling = range.contextTokens >= ceilingTokens * 1.4;
    const minRecSaving = 0.14 * priceScale;
    const minStrongSaving = 0.36 * priceScale;

    let level = 'not_worth';
    let verdictTitle = '暂不划算（继续吃缓存更省）';

    if (chat.length <= 1) {
        level = 'none';
        verdictTitle = '暂无对话可压缩';
    } else if (hasPendingDraft && upfrontNetCost < -0.08 * priceScale) {
        level = 'strong';
        verdictTitle = '⚡ 已有草案且缓存偏冷，立即应用当场立省';
    } else if (hasPendingDraft && upfrontNetCost <= 0) {
        level = 'recommended';
        verdictTitle = '⚡ 已有草案，应用压缩首轮即可回本';
    } else if (!canCompactRange || netFreedTokens < MIN_FREED_TOKENS_FOR_HINT) {
        level = 'not_worth';
        verdictTitle = canCompactRange ? '可释放体量偏小，暂不建议压缩' : '未归档热对话尚少，暂无需压缩';
    } else if (
        (breakEvenTurns <= 7 && horizonNetSaving >= minStrongSaving) ||
        (hitHardCeiling && horizonNetSaving > 0)
    ) {
        level = 'strong';
        verdictTitle = '🔥 强烈建议现在压缩';
    } else if (
        (breakEvenTurns <= Math.min(12, Math.floor(horizonTurns * 0.55)) && horizonNetSaving >= minRecSaving) ||
        (hitSoftCeiling && horizonNetSaving > 0)
    ) {
        level = 'recommended';
        verdictTitle = '✅ 推荐现在压缩（性价比已到甜点）';
    } else if (
        (breakEvenTurns <= Math.min(20, Math.floor(horizonTurns * 0.85)) && horizonNetSaving > 0) ||
        (cacheTemp === 'warm' && breakReturnBonus >= 0.03 * priceScale && breakEvenTurns <= 24)
    ) {
        level = 'watch';
        verdictTitle = cacheTemp === 'warm' && breakReturnBonus >= 0.03 * priceScale
            ? '⏳ 连续玩临界，但若准备休息可趁热先压'
            : '⏳ 接近划算区间（可等本幕收尾再压）';
    }

    const tokLabel = range.contextTokens > 0
        ? `${range.isExactTelemetry ? '' : '~'}${fmtK(range.contextTokens)}`
        : `${range.activeVisibleTurns}轮`;
    const beRound = Number.isFinite(breakEvenTurns) ? Math.max(0, Math.round(breakEvenTurns)) : null;

    let barLabel;
    if (level === 'strong' && hasPendingDraft && upfrontNetCost <= 0) {
        barLabel = `⚡ 立即应用压缩 (立省${fmtUsd(-upfrontNetCost)})`;
    } else if (level === 'recommended' && hasPendingDraft && upfrontNetCost <= 0) {
        barLabel = `⚡ 应用压缩 (立省${fmtUsd(-upfrontNetCost)})`;
    } else if (level === 'strong') {
        barLabel = cacheTemp === 'cold'
            ? `🔥 建议压缩 · ${tokLabel} (已冷·${beRound}轮回本)`
            : `🔥 建议压缩 · ${tokLabel} (${beRound}轮回本)`;
    } else if (level === 'recommended') {
        barLabel = cacheTemp === 'cold'
            ? `大幕压缩 · ${tokLabel} (已冷·${beRound}轮回本)`
            : `大幕压缩 · ${tokLabel} (${beRound}轮回本)`;
    } else if (level === 'watch') {
        barLabel = `大幕压缩 · ${tokLabel} (${beRound}轮回本)`;
    } else if (cfg.archivedUpToFloor > 0) {
        barLabel = `大幕压缩 · ${tokLabel} (已归#${cfg.archivedUpToFloor})`;
    } else {
        barLabel = `大幕压缩 (${tokLabel})`;
    }

    let summaryText = '';
    if (level === 'none') {
        summaryText = '当前只有 #0 开场白，尚无历史上下文可归档。';
    } else if (hasPendingDraft && upfrontNetCost <= 0) {
        summaryText = `你已生成待应用草案，且当前${cacheTempLabel}；现在直接点应用可避开大上下文冷建，下一轮当场立省约 ${fmtUsd(-upfrontNetCost)}，后续每轮再省 ${fmtUsd(savingPerTurn)}。`;
    } else if (level === 'not_worth') {
        const waitHint = turnsUntilWorth
            ? `按近况每轮涨 ~${fmtK(avgGrowthTokens)} tok 估算，再聊约 ${turnsUntilWorth} 轮后进入划算区间。`
            : '当前继续吃 95% 隐式缓存更省钱。';
        summaryText = !canCompactRange
            ? `未归档热对话仅 ${range.activeVisibleTurns} 轮（设定保留尾部 ${keepTailTurns} 轮）。${waitHint}`
            : `当前压缩仅净减 ~${fmtK(netFreedTokens)} tok，需约 ${beRound ?? '∞'} 轮才回本（未来 ${horizonTurns} 轮预计${horizonNetSaving >= 0 ? `仅省 ${fmtUsd(horizonNetSaving)}` : `净亏 ${fmtUsd(-horizonNetSaving)}`}）。${waitHint}`;
    } else {
        const timingHint = cacheTemp === 'cold'
            ? `当前距上轮已 ${fmtIdleDuration(idleMin)}（缓存大概率已过期）；若接下来预计续玩超过 ${beRound} 轮，现在直接压比硬扛大上下文更省（且比先热身一轮再压略省）。`
            : breakReturnBonus > 0
                ? `当前缓存仍热，趁热生成草案仅约 ${fmtUsd(draftCostNow)}（比缓存过期后再压省 ${fmtUsd(Math.max(0, draftCostCold - draftCostNow))}）；即便压完马上休息，下次冷启动回来第 1 轮就能净赚 ${fmtUsd(breakReturnBonus)}！`
                : `当前缓存仍热，趁热生成草案仅约 ${fmtUsd(draftCostNow)}；压完约 ${beRound} 轮回本，未来 ${horizonTurns} 轮预计净省 ${fmtUsd(Math.max(0, horizonNetSaving))}。`;
        summaryText = timingHint;
    }

    const barTooltip = level === 'none'
        ? '大幕结案压缩 (/compact)、6 维活态导演档案与已归档原楼层回查'
        : [
            `${verdictTitle}`,
            `缓存状态：${cacheTempLabel} · 模型：${pricing.label}${isDefaultPricing ? ' (默认估算)' : ''}`,
            `范围：#${startFloor}~#${endFloor}（${fmtK(range.contextTokens)} → ${fmtK(postContextTokens)}，净减 ~${fmtK(netFreedTokens)}）`,
            `预计费用：草案 ~${fmtUsd(draftCostNow)} + 压后重建 ~${fmtUsd(rebuildCost)} · 每轮省 ${fmtUsd(savingPerTurn)} · ${beRound !== null ? `约 ${beRound} 轮回本` : '暂难回本'}`,
            `未来 ${horizonTurns} 轮净省：${horizonNetSaving >= 0 ? `+${fmtUsd(horizonNetSaving)}` : `-${fmtUsd(-horizonNetSaving)}`}（外生冷未命中率 ${Math.round(pColdEff * 100)}%）`,
        ].join('\n');

    return {
        level,
        verdictTitle,
        summaryText,
        barLabel,
        barTooltip,
        suggestHint: level === 'recommended' || level === 'strong',
        range,
        startFloor,
        endFloor,
        visibleFloorsInRange,
        estFreedTokens,
        estNewArchiveTokens,
        netFreedTokens,
        postContextTokens,
        willUseFullText,
        hasPendingDraft,
        model: activeModel || 'gemini-4-neon',
        modelLabel: pricing.label,
        isDefaultPricing,
        pricing,
        avgGrowthTokens,
        recentAvgCost,
        recentInputShare,
        recentAvgThought,
        recentTurnsSampled: last10.length,
        pColdBase,
        pColdEff,
        idleMin,
        qNow,
        cacheTemp,
        cacheTempLabel,
        estDraftTailTokens,
        estDraftOutTokens,
        draftCostNow,
        draftCostWarm,
        draftCostCold,
        rebuildCost,
        upfrontNetCost,
        savingPerTurn,
        breakEvenTurns,
        horizonTurns,
        horizonNetSaving,
        breakReturnBonus,
        savedByCacheReuse,
        turnsUntilWorth,
        canCompactRange,
    };
}

export function getCompactionRuntimeStatus(context = getContext()) {
    const cfg = getCompactConfig(context);
    const advice = computeSmartCompactAdvice(context);
    const range = advice.range;
    return {
        enabled: cfg.enabled,
        hasArchive: Boolean(cfg.archiveText.trim()),
        archivedUpToFloor: cfg.archivedUpToFloor,
        compactionCount: cfg.compactionCount,
        recallEnabled: cfg.recallEnabled,
        warnTokenK: cfg.warnTokenK,
        planningHorizonTurns: cfg.planningHorizonTurns,
        activeVisibleTurns: range.activeVisibleTurns,
        contextTokens: range.contextTokens,
        isExactTelemetry: range.isExactTelemetry,
        estFreedTokens: range.estFreedTokens,
        suggestHint: advice.suggestHint,
        advice,
        isGeneratingDraft,
        isRecalling,
        recallPassCount,
    };
}

function sanitizeArchiveForInjection(text) {
    // Strip raw <game> / <options> tags so CatGod's `isValidWiChunk` never filters out our block
    return String(text ?? '')
        .replace(/<\/?(?:game|options)>/gi, '')
        .trim();
}

function buildTurnZeroSystemBlock(cfg) {
    const parts = [];
    const cleanArchive = sanitizeArchiveForInjection(cfg.archiveText);

    if (cfg.enabled && cleanArchive) {
        parts.push(
            `=== 【RP STUDIO 活态导演档案（截至 #${cfg.archivedUpToFloor} 楼大幕交接状态）】===`,
            '以下为本局早期已归档楼层（#1~#' + cfg.archivedUpToFloor + '）的权威状态压缩档案，地位等同于已发生的真实历史，请严格遵循其中的 OOC 共识、Taste 约束、道具契约与角色信息差边界（严禁越界剧透）：',
            '',
            cleanArchive,
            '=== 【活态导演档案结束】===',
        );
    }

    if (cfg.recallEnabled && cfg.archivedUpToFloor >= 1) {
        parts.push(
            '',
            `=== 【已归档原楼层按需无痕闪回协议（#1~#${cfg.archivedUpToFloor} 已归档）】===`,
            '常规剧情推进直接依据上方《活态导演档案》与最近热对话即可，无需回查。',
            '仅当遇到以下情况——① 玩家主动追问早期已归档剧情的具体台词/细节/暗号/数字；② 需要兑现或核对早期某件道具/契约/伏笔的精确原文措辞，而档案中仅有摘要——你可以在本轮**暂停撰写正文**，仅输出一个独占行的 `rp-recall` JSON 代码块向系统调取原楼层：',
            '```rp-recall',
            '{"floors": [[17, 19]], "queries": ["怀表", "紫藤花", "赌约"]}',
            '```',
            '- `floors`（可选）：若《活态导演档案》条目旁标有 `[#17-#19]` 楼层坐标，直接填入 `[[17, 19]]` 即可一发精确取回原文；',
            '- `queries`（可选）：填入 2~5 个具体名词/实体/台词片段（系统会自动按多词权重与问答上下文窗口召回最匹配的已归档楼层）。',
            '注意：一旦输出 `rp-recall` 块，本轮不要同时写正式剧情正文；系统会自动无痕删除该临时请求并把召回的原楼层附在当前轮重新唤醒你作答。',
            '=== 【闪回协议结束】===',
        );
    }

    return parts.join('\n').trim();
}

function extractFloorPreview(msg, maxChars = 30) {
    const clean = String(msg?.mes ?? '')
        .replace(THINK_STRIP_RE, '')
        .replace(PREVIEW_STRIP_RE, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!clean) return '（空消息）';
    return clean.length > maxChars ? `${clean.slice(0, maxChars)}…` : clean;
}

function buildCompactDraftPrompt({ cfg, chat, startFloor, endFloor, forceFullText = false, context = null }) {
    const template = (cfg.customTemplate || '').trim() || DEFAULT_COMPACT_TEMPLATE;
    const prevArchive = sanitizeArchiveForInjection(cfg.archiveText) || '（本局首次大幕压缩，暂无上一版档案）';

    let nonSystemCount = 0;
    for (let i = startFloor; i <= endFloor; i++) {
        const m = chat[i];
        if (m && !m.is_system && !m.extra?.rp_tool_result) nonSystemCount++;
    }
    const includeHiddenFallback = nonSystemCount === 0;

    const tokInfo = estimateCurrentContextTokens(chat, cfg);
    const maxCtx = Number(context?.maxContext) || 0;
    const useCacheReuse = Boolean(
        !forceFullText &&
        !includeHiddenFallback &&
        !(maxCtx > 0 && tokInfo.contextTokens > maxCtx - 8000)
    );

    if (useCacheReuse) {
        const anchorLines = [];
        for (let i = startFloor; i <= endFloor; i++) {
            const m = chat[i];
            if (!m || m.is_system || m.extra?.rp_tool_result) continue;

            const speaker = m.is_user ? `玩家(${m.name || 'User'})` : `AI(${m.name || 'Char'})`;
            const tags = [];
            if (m.extra?.rp_star) {
                tags.push(m.extra.rp_star_note ? `⭐重点书签:${m.extra.rp_star_note}` : '⭐重点书签');
            }
            if (m.extra?.rp_folded) {
                tags.push('OOC折叠协商');
            }
            const tagSuffix = tags.length > 0 ? ` | ${tags.join(' | ')}` : '';
            const preview = extractFloorPreview(m, 30);
            anchorLines.push(`#${i} [${speaker}${tagSuffix}] 「${preview}」`);
        }

        if (anchorLines.length === 0) {
            throw new Error(`所选楼层范围 #${startFloor}~#${endFloor} 内没有可归档的有效消息。`);
        }

        let boundaryNote = `⚠️ 归档范围严格截止到 **#${endFloor}** 为止（共 ${anchorLines.length} 层楼）。`;
        for (let i = endFloor + 1; i < chat.length; i++) {
            const m = chat[i];
            if (!m || m.is_system || m.extra?.rp_tool_result) continue;
            const nextPreview = extractFloorPreview(m, 26);
            boundaryNote = `⚠️ 归档范围严格截止到 **#${endFloor}** 为止；上方对话中从 **#${i}**（「${nextPreview}」）开始的近期热对话属于保留原文，**严禁提前归档或剧透进本幕档案**！`;
            break;
        }

        const promptBody = [
            '【RP Studio 大幕结案压缩任务（场外导演场记模式 · 热缓存直读）】',
            `现在需要你将本局 **#${startFloor} ~ #${endFloor} 楼** 的剧场正文与场外 OOC 协商记录，与《上一版活态导演档案》做一次严谨的**增量状态交接（State Handoff）**。`,
            `待归档的 #${startFloor}~#${endFloor} 全部正文、OOC 讨论与 <comment> 均已完整保留在**上方已缓存的对话历史**中（无需重复粘贴全文），请直接回溯上方对话上下文逐一提炼，并严格对照下方「楼层坐标锚点表」核对楼层号、书签与截止边界。`,
            boundaryNote,
            '',
            '【硬性执行要求】',
            '1. **严格按下方给定的 6 个维度标题依序输出**，一栏不少、不要改标题名。',
            '2. **高度重视玩家的 OOC 讨论、临时加的设定、文风纠正与 `⭐重点书签` 楼层**：对照下方锚点表里标有 `⭐重点书签` 或 `OOC折叠协商` 的楼层，玩家在聊天模式或括号里确认的共识、否决的方案、延后触发的伏笔必须写进第 1 栏或第 5 栏，绝不能像普通剧情摘要那样漏掉！',
            '3. **附上原楼层坐标 `[#起始楼-#结束楼]`**：在第 3 栏（关键道具/契约）、第 5 栏（未决伏笔）和第 6 栏（分幕剧情年表）的条目末尾，保留旧档已有的 `[#...]` 坐标，并为本幕新增条目参照下方锚点表附上准确的 `[#楼层]` 或 `[#起-#止]` 坐标，以便后续无痕闪回一发命中！',
            '4. **动态销项与防膨胀**：第 2 栏直接覆写为截至 #' + endFloor + ' 楼结束时的最新实时身体/穿戴/生效机制快照（注意不要把 #' + endFloor + ' 之后保留热对话里的变化写进去）；已失效归还的道具、已揭晓回收的伏笔及时销项并归入第 6 栏年表；第 4 栏务必写清角色之间的**信息差边界（谁知道什么、谁绝不知道什么）**。',
            '5. 本轮请暂停猫神撒娇寒暄，也**不要输出 `<game>` 或 `<options>` 标签**，直接将完整的新版 6 栏档案包裹在唯一的 ```rp-compact 代码块中输出：',
            '```rp-compact',
            '（在此输出完整 6 栏活态导演档案）',
            '```',
            '',
            '=== 必须严格遵循的 6 栏结构规范 ===',
            template,
            '',
            '=== 上一版活态导演档案（在此基础上增量合并/覆写/销项）===',
            prevArchive,
            '',
            `=== 待归档楼层坐标锚点表（#${startFloor} ~ #${endFloor}，正文请直接读取上方对话历史）===`,
            anchorLines.join('\n'),
        ].join('\n');

        return { promptBody, mode: 'cache_reuse', floorCount: anchorLines.length };
    }

    const floorLines = [];
    for (let i = startFloor; i <= endFloor; i++) {
        const m = chat[i];
        if (!m || m.extra?.rp_tool_result) continue;
        if (m.is_system && !includeHiddenFallback) continue;

        const speaker = m.is_user ? `玩家(${m.name || 'User'})` : `AI(${m.name || 'Char'})`;
        const tags = [];
        if (m.extra?.rp_star) {
            tags.push(m.extra.rp_star_note ? `⭐重点书签:${m.extra.rp_star_note}` : '⭐重点书签');
        }
        if (m.extra?.rp_folded) {
            tags.push('OOC折叠协商');
        }
        if (m.is_system) {
            tags.push('已隐藏楼层重读');
        }
        const tagSuffix = tags.length > 0 ? ` [${tags.join(' | ')}]` : '';
        const cleanBody = String(m.mes ?? '').replace(THINK_STRIP_RE, '').trim();
        if (!cleanBody) continue;
        floorLines.push(`[#${i} ${speaker}${tagSuffix}]\n${cleanBody}`);
    }

    if (floorLines.length === 0) {
        throw new Error(`所选楼层范围 #${startFloor}~#${endFloor} 内没有可归档的有效消息。`);
    }

    const promptBody = [
        '【RP Studio 大幕结案压缩任务（场外导演场记模式 · 完整原文）】',
        `现在需要你将本局 **#${startFloor} ~ #${endFloor} 楼** 的剧场正文与场外 OOC 协商记录，与《上一版活态导演档案》做一次严谨的**增量状态交接（State Handoff）**。`,
        '',
        '【硬性执行要求】',
        '1. **严格按下方给定的 6 个维度标题依序输出**，一栏不少、不要改标题名。',
        '2. **高度重视玩家的 OOC 讨论、临时加的设定、文风纠正与 `⭐重点书签` 楼层**：玩家在聊天模式或括号里确认的共识、否决的方案、延后触发的伏笔必须写进第 1 栏或第 5 栏，绝不能像普通剧情摘要那样漏掉！',
        '3. **附上原楼层坐标 `[#起始楼-#结束楼]`**：在第 3 栏（关键道具/契约）、第 5 栏（未决伏笔）和第 6 栏（分幕剧情年表）的条目末尾，保留旧档已有的 `[#...]` 坐标，并为本幕新增条目附上准确的 `[#楼层]` 或 `[#起-#止]` 坐标（直接参考下方原文标头里的 `#数字`），以便后续无痕闪回一发命中！',
        '4. **动态销项与防膨胀**：第 2 栏直接覆写为截至 #' + endFloor + ' 楼结束时的最新实时身体/穿戴/生效机制快照；已失效归还的道具、已揭晓回收的伏笔及时销项并归入第 6 栏年表；第 4 栏务必写清角色之间的**信息差边界（谁知道什么、谁绝不知道什么）**。',
        '5. 本轮请暂停猫神撒娇寒暄，也**不要输出 `<game>` 或 `<options>` 标签**，直接将完整的新版 6 栏档案包裹在唯一的 ```rp-compact 代码块中输出：',
        '```rp-compact',
        '（在此输出完整 6 栏活态导演档案）',
        '```',
        '',
        '=== 必须严格遵循的 6 栏结构规范 ===',
        template,
        '',
        '=== 上一版活态导演档案（在此基础上增量合并/覆写/销项）===',
        prevArchive,
        '',
        `=== 本次待归档楼层原文（#${startFloor} ~ #${endFloor}）===`,
        floorLines.join('\n\n'),
    ].join('\n');

    return { promptBody, mode: 'full_text', floorCount: floorLines.length };
}

function extractArchiveFromReply(rawMes) {
    const stripped = String(rawMes ?? '').replace(THINK_STRIP_RE, '').trim();
    if (!stripped) return '';

    const fenced = stripped.match(COMPACT_FENCE_RE);
    if (fenced && fenced[1]?.trim()) {
        return sanitizeArchiveForInjection(fenced[1]);
    }

    // Fallback if model omitted ```rp-compact fences
    const firstHeaderIdx = stripped.indexOf('【世界观基线');
    if (firstHeaderIdx !== -1) {
        return sanitizeArchiveForInjection(stripped.slice(firstHeaderIdx));
    }
    const anyBracketIdx = stripped.indexOf('【');
    if (anyBracketIdx !== -1) {
        return sanitizeArchiveForInjection(stripped.slice(anyBracketIdx));
    }
    return sanitizeArchiveForInjection(stripped);
}

async function safelyRemoveTailFloorsFrom(context, origLen) {
    while (context.chat.length > origLen) {
        const idx = context.chat.length - 1;
        try {
            await deleteMessage(idx, undefined, false, false);
        } catch (err) {
            console.warn('[rp-studio] deleteMessage fallback:', err);
        }
        if (context.chat.length > idx) {
            context.chat.splice(idx, 1);
            document.querySelector(`.mes[mesid="${idx}"]`)?.remove();
        }
    }
}

/**
 * Generates an updated 6-Dimension Living Director Archive draft for `[startFloor, endFloor]`
 * by temporarily running in CatGod Chat Mode (preserving `soliumbra_reply` anti-audit + 95% KV cache!),
 * then cleanly deleting the temporary request & reply floors so zero trace remains in the chat.
 */
export async function generateCompactDraft({ startFloor, endFloor, forceFullText } = {}) {
    const context = getContext();
    if (!context?.chatId || !Array.isArray(context.chat)) {
        throw new Error('请先打开一个聊天记录。');
    }
    if (isGenerating() || isGeneratingDraft || isRecalling) {
        throw new Error('当前正在生成消息中，请等待本轮生成结束后再执行压缩。');
    }

    const sFloor = Math.trunc(Number(startFloor));
    const eFloor = Math.trunc(Number(endFloor));
    if (!Number.isFinite(sFloor) || !Number.isFinite(eFloor) || sFloor < 1 || eFloor < sFloor || eFloor >= context.chat.length) {
        throw new Error(`非法的归档楼层范围：#${startFloor} ~ #${endFloor}（#0 开场白必须保留，且结束楼层不能超过 #${context.chat.length - 1}）。`);
    }

    const cfg = getCompactConfig(context);
    const useForceFull = forceFullText !== undefined ? Boolean(forceFullText) : cfg.forceFullTextDraft;
    const draftReq = buildCompactDraftPrompt({
        cfg,
        chat: context.chat,
        startFloor: sFloor,
        endFloor: eFloor,
        forceFullText: useForceFull,
        context,
    });

    const origChatLen = context.chat.length;
    const restoreCatGodMode = switchCatGodToChatModeTemporarily(context);

    isGeneratingDraft = true;
    window.__rpsSuppressTelemetryAttach = true;
    window.__rpsNextTelemetryTag = 'compact';
    window.__rpsNextTelemetryMeta = { startFloor: sFloor, endFloor: eFloor, mode: draftReq.mode };
    notifyCompactionState();

    let extractedDraft = '';
    try {
        const tempUserMsg = {
            name: context.name1 || 'User',
            is_user: true,
            is_system: false,
            send_date: getMessageTimeStamp(),
            mes: draftReq.promptBody,
            extra: {
                rp_compact_temp: true,
            },
        };
        context.chat.push(tempUserMsg);
        addOneMessage(tempUserMsg);

        await Generate('normal', { automatic_trigger: true });

        if (context.chat.length > origChatLen + 1) {
            const aiReply = context.chat[context.chat.length - 1];
            if (aiReply && !aiReply.is_user) {
                extractedDraft = extractArchiveFromReply(aiReply.mes);
            }
        }

        if (!extractedDraft) {
            throw new Error('未能从模型回复中提取到有效的 6 栏档案文本（可能生成被中止或返回为空）。');
        }
        setPendingDraft({
            chatId: context.chatId,
            text: extractedDraft,
            startFloor: sFloor,
            endFloor: eFloor,
            mode: draftReq.mode,
        });
        return {
            draftText: extractedDraft,
            startFloor: sFloor,
            endFloor: eFloor,
            mode: draftReq.mode,
        };
    } finally {
        window.__rpsSuppressTelemetryAttach = false;
        window.__rpsNextTelemetryTag = null;
        window.__rpsNextTelemetryMeta = null;
        restoreCatGodMode();
        await safelyRemoveTailFloorsFrom(context, origChatLen);
        isGeneratingDraft = false;
        notifyCompactionState();
        await saveChatConditional().catch(() => {});
    }
}

/**
 * Commits the reviewed 6-Dimension Archive to `chatMetadata.rp_studio_compact`,
 * snapshots previous hidden states for 1-click Undo, hides `startFloor..endFloor` (`#0` stays visible!),
 * and flags CatGod to refresh its Turn-0 cache baseline on the next message.
 */
export async function applyCompaction({ archiveText, startFloor, endFloor, keepTailTurns } = {}) {
    const context = getContext();
    if (!context?.chatId || !Array.isArray(context.chat)) {
        throw new Error('当前没有打开的聊天。');
    }
    const cleanText = sanitizeArchiveForInjection(archiveText);
    if (!cleanText) {
        throw new Error('活态导演档案内容不能为空，请先生成或填写档案文本。');
    }

    const sFloor = Math.trunc(Number(startFloor));
    const eFloor = Math.trunc(Number(endFloor));
    if (!Number.isFinite(sFloor) || !Number.isFinite(eFloor) || sFloor < 1 || eFloor < sFloor || eFloor >= context.chat.length) {
        throw new Error(`非法的隐藏楼层范围：#${startFloor} ~ #${endFloor}（#0 开场白不可隐藏）。`);
    }

    const prev = getCompactConfig(context);
    const prevHiddenStates = [];
    for (let i = sFloor; i <= eFloor; i++) {
        prevHiddenStates.push(Boolean(context.chat[i]?.is_system));
    }

    const snapshot = {
        id: `snap_${Date.now()}`,
        ts: new Date().toISOString(),
        startFloor: sFloor,
        endFloor: eFloor,
        prevArchiveText: prev.archiveText,
        prevArchivedUpToFloor: prev.archivedUpToFloor,
        prevCompactionCount: prev.compactionCount,
        prevHiddenStates,
    };

    // Hide sFloor..eFloor (`unhide = false` sets `is_system = true` and updates DOM + saves chat)
    await hideChatMessageRange(sFloor, eFloor, false);

    const nextSnapshots = [...prev.snapshots, snapshot].slice(-MAX_SNAPSHOTS);
    const updated = await saveCompactConfig({
        enabled: true,
        archiveText: cleanText,
        archivedUpToFloor: Math.max(prev.archivedUpToFloor || 0, eFloor),
        keepTailTurns: keepTailTurns !== undefined ? keepTailTurns : prev.keepTailTurns,
        compactionCount: (prev.compactionCount || 0) + 1,
        lastCompactedAt: snapshot.ts,
        snapshots: nextSnapshots,
    }, context);

    clearPendingDraft(context.chatId);
    window.__catgodPendingCacheRebuild = true;
    notifyCompactionState();
    return updated;
}

/**
 * Rolls back the most recent compaction: restores exact per-floor `is_system` states
 * and reverts `archiveText` & `archivedUpToFloor` to the pre-compaction snapshot.
 */
export async function rollbackLastCompaction() {
    const context = getContext();
    if (!context?.chatId || !Array.isArray(context.chat)) {
        throw new Error('当前没有打开的聊天。');
    }
    const prev = getCompactConfig(context);
    if (!prev.snapshots.length) {
        throw new Error('当前没有可撤销的压缩快照。');
    }

    const snap = prev.snapshots[prev.snapshots.length - 1];
    const maxValid = context.chat.length - 1;
    const sFloor = Math.max(1, Math.min(maxValid, snap.startFloor));
    const eFloor = Math.max(sFloor, Math.min(maxValid, snap.endFloor));

    if (maxValid >= 1 && eFloor >= sFloor) {
        // First unhide the compacted range, then re-apply any individual pre-existing hidden floors
        await hideChatMessageRange(sFloor, eFloor, true);
        if (Array.isArray(snap.prevHiddenStates)) {
            for (let offset = 0; offset < snap.prevHiddenStates.length; offset++) {
                const floorIdx = snap.startFloor + offset;
                if (snap.prevHiddenStates[offset] && floorIdx >= 1 && floorIdx <= maxValid) {
                    await hideChatMessageRange(floorIdx, floorIdx, false);
                }
            }
        }
    }

    const updated = await saveCompactConfig({
        archiveText: snap.prevArchiveText ?? '',
        archivedUpToFloor: snap.prevArchivedUpToFloor ?? 0,
        compactionCount: Math.max(0, snap.prevCompactionCount ?? (prev.compactionCount - 1)),
        lastCompactedAt: '',
        snapshots: prev.snapshots.slice(0, -1),
    }, context);

    clearPendingDraft(context.chatId);
    window.__catgodPendingCacheRebuild = true;
    notifyCompactionState();
    return { restoredRange: [sFloor, eFloor], config: updated };
}

export function parseRecallBlock(messageText) {
    const stripped = String(messageText ?? '').replace(THINK_STRIP_RE, '');
    const match = stripped.match(RECALL_FENCE_RE);
    if (!match || !match[1]) return null;
    try {
        const parsed = JSON.parse(match[1].trim());
        if (!parsed || typeof parsed !== 'object') return null;
        const floors = Array.isArray(parsed.floors) ? parsed.floors : [];
        const queries = Array.isArray(parsed.queries)
            ? parsed.queries
            : (typeof parsed.queries === 'string' ? [parsed.queries] : (typeof parsed.query === 'string' ? [parsed.query] : []));
        if (floors.length === 0 && queries.length === 0) return null;
        return { floors, queries };
    } catch (err) {
        console.warn('[rp-studio] rp-recall JSON parse failed:', err);
        return null;
    }
}

function formatRecalledBlocksForPrompt(recallResult, reachedCap) {
    const blocks = recallResult?.blocks ?? [];
    const lines = [
        '',
        '=== 【系统无痕闪回：已调取归档原楼层片段（仅本轮临时可见）】===',
    ];
    if (blocks.length === 0) {
        lines.push('（未在已归档楼层中检索到匹配条目，请直接依据《活态导演档案》与现有上下文推进或向玩家确认。）');
    } else {
        for (const b of blocks) {
            lines.push(`--- 归档片段 ${b.range}（${b.reason}）---`);
            for (const f of b.floors ?? []) {
                const who = f.role === 'user' ? `玩家(${f.name || 'User'})` : `AI(${f.name || 'Char'})`;
                const star = f.starred ? (f.star_note ? ` [⭐${f.star_note}]` : ' [⭐]') : '';
                lines.push(`[#${f.floor} ${who}${star}]\n${f.text}`);
            }
        }
    }
    if (reachedCap) {
        lines.push('【重要提示】已达本轮回查次数上限，请直接依据上述召回原文正式回复玩家，**切勿**再次输出 `rp-recall` 代码块！');
    } else {
        lines.push('【提示】请基于上述召回的原楼层事实直接正式回复玩家（无需向玩家提及后台检索过程）。');
    }
    lines.push('=== 【无痕闪回结束】===');
    return lines.join('\n');
}

/**
 * Parses a human search input like `#17-#19 紫藤花 怀表` or `12-15` into `{ floors, queries }`
 * and queries `/chats/recall` for the UI manual search panel.
 */
export async function manualRecallSearch({ queryInput, onlyArchived = true } = {}) {
    const context = getContext();
    const avatar = context?.characters?.[context.characterId]?.avatar;
    if (!avatar || !context?.chatId) {
        throw new Error('请先打开一个角色聊天。');
    }
    const raw = String(queryInput ?? '').trim();
    if (!raw) {
        throw new Error('请输入要回查的楼层号（如 17-19）或关键词（如 怀表 赌约）。');
    }

    const floors = [];
    let leftover = raw;

    if (/^#?\d{1,5}$/.test(raw)) {
        floors.push(Number(raw.replace('#', '')));
        leftover = '';
    } else {
        const coordRe = /(?:^|\s)(?:#(\d{1,5})(?:\s*[-~～至到]\s*#?(\d{1,5}))?|(\d{1,5})\s*[-~～至到]\s*#?(\d{1,5}))(?=\s|$)/g;
        leftover = raw.replace(coordRe, (_full, hStart, hEnd, rStart, rEnd) => {
            if (hStart !== undefined) {
                const s = Number(hStart);
                const e = hEnd !== undefined ? Number(hEnd) : s;
                floors.push(hEnd !== undefined ? [Math.min(s, e), Math.max(s, e)] : s);
            } else if (rStart !== undefined && rEnd !== undefined) {
                const s = Number(rStart);
                const e = Number(rEnd);
                floors.push([Math.min(s, e), Math.max(s, e)]);
            }
            return ' ';
        }).trim();
    }

    const queries = leftover ? leftover.split(/[\s,，、；;]+/).filter(Boolean) : [];
    const cfg = getCompactConfig(context);
    const maxFloor = onlyArchived && cfg.archivedUpToFloor >= 1 ? cfg.archivedUpToFloor : null;

    return bridgeApi.recallChatFloors({
        avatar,
        chat_file: context.chatId,
        max_floor: maxFloor,
        floors,
        queries,
        max_windows: 5,
        max_chars: 8000,
    });
}

function summarizeMessageContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(p => (typeof p === 'string' ? p : p?.text ?? '')).join('\n');
    }
    return '';
}

function appendTextToMessageContent(msg, appendix) {
    if (Array.isArray(msg.content)) {
        msg.content = [...msg.content, { type: 'text', text: `\n${appendix}` }];
    } else {
        msg.content = `${String(msg.content ?? '')}\n${appendix}`;
    }
}

export function initCompaction() {
    const { eventSource, eventTypes } = getContext();

    // 1) Turn-0 static prefix injection (lands in CatGod's `preHistChunks` -> `worldPartText` in BOTH Theater & Chat modes!)
    //    + one-shot ephemeral `rp-recall` appendix on the player's current user message (zero permanent cache bloat!)
    eventSource.makeFirst(eventTypes.CHAT_COMPLETION_PROMPT_READY, eventData => {
        if (!eventData || eventData.dryRun || !Array.isArray(eventData.chat) || eventData.chat.length === 0) return;
        const context = getContext();
        const cfg = getCompactConfig(context);

        const turnZeroBlock = buildTurnZeroSystemBlock(cfg);
        if (turnZeroBlock) {
            eventData.chat.unshift({
                role: 'system',
                content: turnZeroBlock,
            });
        }

        if (!isGeneratingDraft && oneShotRecallAppendix && oneShotRecallChatId === context?.chatId) {
            const appendix = oneShotRecallAppendix;
            oneShotRecallAppendix = '';
            oneShotRecallChatId = null;

            // Locate player's last user message BEFORE CatGod's `<<<|catgodml|historyEnd>>>` post-history tail blocks
            let histEndIdx = -1;
            for (let i = 0; i < eventData.chat.length; i++) {
                if (CATGOD_HIST_END_RE.test(summarizeMessageContent(eventData.chat[i]?.content))) {
                    histEndIdx = i;
                    break;
                }
            }
            const searchFrom = histEndIdx > 0 ? histEndIdx - 1 : eventData.chat.length - 1;
            let attached = false;
            for (let i = searchFrom; i >= 0; i--) {
                if (eventData.chat[i]?.role === 'user') {
                    appendTextToMessageContent(eventData.chat[i], appendix);
                    attached = true;
                    break;
                }
            }
            if (!attached) {
                eventData.chat.push({ role: 'user', content: appendix });
            }
        }
    });

    eventSource.on(eventTypes.GENERATION_STARTED, (_type, _options, dryRun) => {
        if (!dryRun) stoppedByUser = false;
    });

    eventSource.on(eventTypes.MESSAGE_SENT, () => {
        recallPassCount = 0;
        stoppedByUser = false;
        oneShotRecallAppendix = '';
        oneShotRecallChatId = null;
        notifyCompactionState();
    });

    // 2) Ephemeral zero-trace `rp-recall` loop
    eventSource.on(eventTypes.GENERATION_ENDED, async () => {
        await Promise.resolve();
        if (stoppedByUser || isGeneratingDraft || isRecalling) return;

        const context = getContext();
        if (!context?.chatId || !Array.isArray(context.chat) || context.chat.length === 0) return;

        // Yield if Card-Editing Agent Mode is active
        if (context.chatMetadata?.rp_studio?.agentEnabled) return;

        const cfg = getCompactConfig(context);
        if (!cfg.recallEnabled || cfg.archivedUpToFloor < 1) return;

        const stream = context?.streamingProcessor;
        if (stream?.isStopped || stream?.abortController?.signal?.aborted) return;

        const replyIdx = context.chat.length - 1;
        const reply = context.chat[replyIdx];
        if (!reply || reply.is_user || reply.is_system) return;
        if (handledRecallReplies.has(reply)) return;

        const req = parseRecallBlock(reply.mes);
        if (!req) {
            if (recallPassCount > 0) {
                recallPassCount = 0;
                notifyCompactionState();
            }
            return;
        }

        const maxPasses = isCatGodChatMode(context) ? 2 : 1;
        if (recallPassCount >= maxPasses) {
            toastr.warning(`本轮已达无痕回查上限（${maxPasses} 次），已停止继续回查。`, 'RP Studio');
            recallPassCount = 0;
            notifyCompactionState();
            return;
        }

        handledRecallReplies.add(reply);
        isRecalling = true;
        recallPassCount++;
        notifyCompactionState();

        let shouldRegenerate = false;
        try {
            const avatar = context.characters?.[context.characterId]?.avatar;
            if (!avatar) throw new Error('无法识别当前角色卡文件名。');

            toastr.info(`AI 正在无痕闪回已归档楼层（第 ${recallPassCount}/${maxPasses} 次）…`, 'RP Studio', { timeOut: 2200 });

            const recallRes = await bridgeApi.recallChatFloors({
                avatar,
                chat_file: context.chatId,
                max_floor: cfg.archivedUpToFloor,
                floors: req.floors,
                queries: req.queries,
                max_windows: 3,
                max_chars: 4200,
            });

            const afterCtx = getContext();
            if (afterCtx?.chatId !== context.chatId || stoppedByUser) return;

            // Preserve strictly numeric telemetry of the temporary `rp-recall` turn before deleting it
            const tempRecallMsg = afterCtx.chat[replyIdx];
            const recallTel = tempRecallMsg?.swipe_info?.[tempRecallMsg?.swipe_id]?.extra?.rp_telemetry
                ?? tempRecallMsg?.extra?.rp_telemetry;
            if (recallTel?.usage) {
                appendSessionOpTelemetry({
                    kind: 'recall',
                    ts: recallTel.ts || Date.now(),
                    model: recallTel.model || '',
                    source: recallTel.source || '',
                    elapsedMs: recallTel.elapsedMs || 0,
                    usage: recallTel.usage,
                    cost: recallTel.cost || null,
                    meta: { pass: recallPassCount },
                }, afterCtx).catch(() => {});
            }

            // Delete the temporary `rp-recall` AI reply floor so zero junk stays in chat history!
            await safelyRemoveTailFloorsFrom(afterCtx, replyIdx);
            await saveChatConditional().catch(() => {});

            const reachedCap = recallPassCount >= maxPasses;
            oneShotRecallAppendix = formatRecalledBlocksForPrompt(recallRes, reachedCap);
            oneShotRecallChatId = afterCtx.chatId;
            shouldRegenerate = true;
        } catch (err) {
            console.error('[rp-studio] rp-recall failed:', err);
            toastr.error(`无痕回查失败：${err.message}`, 'RP Studio');
        } finally {
            // Release lock BEFORE scheduling Generate() so next turn's GENERATION_ENDED isn't blocked
            isRecalling = false;
            notifyCompactionState();
        }

        if (shouldRegenerate && !stoppedByUser) {
            setTimeout(() => {
                if (stoppedByUser || isGenerating()) return;
                Generate('normal', { automatic_trigger: true }).catch(err => {
                    oneShotRecallAppendix = '';
                    oneShotRecallChatId = null;
                    recallPassCount = 0;
                    notifyCompactionState();
                    console.error('[rp-studio] recall regenerate failed:', err);
                    toastr.error(`闪回后重新生成失败：${err.message}`, 'RP Studio');
                });
            }, 60);
        }
    });

    eventSource.on(eventTypes.GENERATION_STOPPED, () => {
        stoppedByUser = true;
        recallPassCount = 0;
        oneShotRecallAppendix = '';
        oneShotRecallChatId = null;
        notifyCompactionState();
    });

    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        stoppedByUser = false;
        recallPassCount = 0;
        oneShotRecallAppendix = '';
        oneShotRecallChatId = null;
        notifyCompactionState();
    });
}
