import { saveChatConditional } from '/script.js';
import { getContext } from '/scripts/extensions.js';
import { Popup, POPUP_TYPE } from '/scripts/popup.js';
import { bridgeApi } from './api.js';

const GENERATE_URL_RE = /\/api\/backends\/chat-completions\/generate(?:\?|$)/;
const OPS_META_KEY = 'rp_studio_session_ops';
const MAX_SESSION_OPS = 200;

// USD per 1M tokens (2026.12 AI Studio Gemini 4 + common fallbacks)
const PRICING_TABLE = [
    { match: /gemini[-_ ]?4[-_ ]?(?:h|hydrogen)/i, label: 'Gemini 4 Hydrogen', input: 1.50, cached: 0.075, output: 7.50 },
    { match: /gemini[-_ ]?4[-_ ]?(?:n|neon)/i, label: 'Gemini 4 Neon', input: 3.00, cached: 0.15, output: 15.00 },
    { match: /gemini[-_ ]?4[-_ ]?(?:c|carbon|a|argon)/i, label: 'Gemini 4 Carbon', input: 4.00, cached: 0.20, output: 20.00 },
    { match: /gemini[-_ ]?3(?:\.\d+)?[-_ ]?flash/i, label: 'Gemini 3 Flash', input: 0.50, cached: 0.05, output: 3.00 },
    { match: /gemini[-_ ]?3(?:\.\d+)?[-_ ]?pro/i, label: 'Gemini 3 Pro', input: 2.00, cached: 0.20, output: 12.00 },
    { match: /gemini[-_ ]?2\.5[-_ ]?pro/i, label: 'Gemini 2.5 Pro', input: 1.25, cached: 0.125, output: 10.00 },
    { match: /gemini[-_ ]?2\.5[-_ ]?flash/i, label: 'Gemini 2.5 Flash', input: 0.30, cached: 0.03, output: 2.50 },
    { match: /claude[-_ ]?3\.7|claude[-_ ]?4|sonnet/i, label: 'Claude Sonnet', input: 3.00, cached: 0.30, output: 15.00 },
    { match: /deepseek/i, label: 'DeepSeek', input: 0.28, cached: 0.028, output: 0.42 },
];

let installed = false;
let lastPrefixBlocks = null;
let lastPrefixChatId = null;
let lastCompletedPromptTokens = null;
let lastCompletedModel = null;
let inFlightRecord = null;
let latestCompletedRecord = null;
const listeners = new Set();

export function onTelemetryUpdate(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function notifyTelemetry(record) {
    for (const fn of listeners) {
        try { fn(record); } catch (e) { console.warn('[rp-studio] telemetry listener error', e); }
    }
}

function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function fnv1a(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

function summarizeContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(part => {
            if (typeof part === 'string') return part;
            if (part?.type === 'text') return part.text ?? '';
            return `[${part?.type ?? 'part'}]`;
        }).join('\n');
    }
    return JSON.stringify(content ?? '');
}

function commonPrefixLen(a, b) {
    const len = Math.min(a.length, b.length);
    let i = 0;
    while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i++;
    return i;
}

/**
 * Snapshot prefix blocks from outgoing generate_data (covers both standard `messages` and `tools`,
 * so presets like 小猫之神 SPreset tool-description packing are diagnosed accurately).
 */
function buildPrefixBlocks(payload) {
    const blocks = [];
    if (Array.isArray(payload?.tools) && payload.tools.length > 0) {
        for (let i = 0; i < payload.tools.length; i++) {
            const tool = payload.tools[i];
            const text = JSON.stringify(tool);
            blocks.push({
                kind: 'tool',
                label: `tool[${i}]:${tool?.function?.name ?? tool?.name ?? 'unnamed'}`,
                length: text.length,
                hash: fnv1a(text),
                raw: text,
                preview: text.slice(0, 140),
            });
        }
    }
    if (Array.isArray(payload?.messages)) {
        for (let i = 0; i < payload.messages.length; i++) {
            const m = payload.messages[i];
            const text = summarizeContent(m?.content);
            const full = `${m?.role ?? 'unknown'}:${m?.name ?? ''}:${text}`;
            blocks.push({
                kind: 'message',
                label: `msg[${i}](${m?.role ?? '?'})`,
                length: text.length,
                hash: fnv1a(full),
                raw: full,
                preview: text.replace(/\s+/g, ' ').slice(0, 120),
            });
        }
    }
    return blocks;
}

function comparePrefix(prevBlocks, currBlocks) {
    if (!prevBlocks || prevBlocks.length === 0) {
        return {
            status: 'first',
            matchedCount: 0,
            prevCount: 0,
            currCount: currBlocks.length,
            charMatchPct: 0,
            detail: '本会话首轮请求（基准前缀）',
        };
    }
    const minLen = Math.min(prevBlocks.length, currBlocks.length);
    let matched = 0;
    let matchedChars = 0;
    while (matched < minLen && prevBlocks[matched].hash === currBlocks[matched].hash) {
        matchedChars += prevBlocks[matched].length;
        matched++;
    }

    // Also measure byte/char prefix match INSIDE the first diverging block (critical when a preset
    // packs large context into one giant tool[0]:soliumbra_reply definition whose tail mutates!).
    const prevDiv = prevBlocks[matched];
    const currDiv = currBlocks[matched];
    let intraBlockChars = 0;
    if (prevDiv?.raw && currDiv?.raw && prevDiv.label === currDiv.label) {
        intraBlockChars = commonPrefixLen(prevDiv.raw, currDiv.raw);
        matchedChars += intraBlockChars;
    }

    const prevTotalChars = prevBlocks.reduce((sum, b) => sum + b.length, 0);
    const charMatchPct = prevTotalChars > 0 ? Math.min(100, Math.round((matchedChars / prevTotalChars) * 1000) / 10) : 100;

    // Detect clean chat append right before post-history preset tail blocks
    let tailShiftOffset = -1;
    if (prevDiv) {
        for (let k = matched + 1; k < Math.min(currBlocks.length, matched + 8); k++) {
            if (currBlocks[k].hash === prevDiv.hash) {
                tailShiftOffset = k - matched;
                break;
            }
        }
    }

    const tailBlockCount = prevBlocks.length - matched;
    const isNearEnd = matched >= Math.max(1, prevBlocks.length - 5) && charMatchPct >= 82;
    const isCleanTailShift = tailShiftOffset > 0 && charMatchPct >= 80;
    const isSinglePackHighMatch = prevBlocks.length <= 5 && charMatchPct >= 88;

    if (isNearEnd || isCleanTailShift || isSinglePackHighMatch) {
        const suffix = tailShiftOffset > 0
            ? `（新对话正常追加在后置预设前，末尾 ${tailBlockCount} 块顺延 +${tailShiftOffset}）`
            : intraBlockChars > 0
                ? `（仅单块尾部微调，前部字符仍保持一致）`
                : '（客户端前缀稳定）';
        return {
            status: 'stable',
            matchedCount: matched,
            prevCount: prevBlocks.length,
            currCount: currBlocks.length,
            charMatchPct,
            detail: `前 ${matched}/${prevBlocks.length} 块（约 ${charMatchPct}% 字符）逐字一致${suffix}`,
        };
    }

    return {
        status: 'broken',
        matchedCount: matched,
        prevCount: prevBlocks.length,
        currCount: currBlocks.length,
        charMatchPct,
        divergeIndex: matched,
        prevLabel: prevDiv?.label ?? '(none)',
        currLabel: currDiv?.label ?? '(none)',
        prevPreview: prevDiv?.preview ?? '',
        currPreview: currDiv?.preview ?? '',
        detail: `前缀在第 ${matched} 块（${currDiv?.label ?? prevDiv?.label}）提前分叉（仅前 ${matched}/${prevBlocks.length} 块、约 ${charMatchPct}% 字符一致）`,
    };
}

export function getModelPricing(model) {
    return PRICING_TABLE.find(entry => entry.match.test(String(model ?? ''))) ?? null;
}

export function estimateCost(model, usage) {
    if (!usage) return null;
    const rate = getModelPricing(model);
    if (!rate) return null;
    const promptTotal = usage.promptTokens ?? 0;
    const cached = Math.min(usage.cachedTokens ?? 0, promptTotal);
    const uncached = Math.max(0, promptTotal - cached);
    const outputTotal = (usage.outputTokens ?? 0) + (usage.thoughtTokens ?? 0);
    const inputCost = (uncached / 1e6) * rate.input;
    const cachedCost = (cached / 1e6) * rate.cached;
    const outputCost = (outputTotal / 1e6) * rate.output;
    const uncachedEquivalent = (promptTotal / 1e6) * rate.input + outputCost;
    const total = inputCost + cachedCost + outputCost;
    return {
        modelLabel: rate.label,
        total,
        inputCost,
        cachedCost,
        outputCost,
        saved: Math.max(0, uncachedEquivalent - total),
    };
}

function extractUsageFromChunk(obj, acc) {
    if (!obj || typeof obj !== 'object') return;
    const gm = obj.usageMetadata ?? obj.response?.usageMetadata;
    if (gm && typeof gm === 'object') {
        if (Number.isFinite(gm.promptTokenCount)) acc.promptTokens = gm.promptTokenCount;
        if (Number.isFinite(gm.cachedContentTokenCount)) acc.cachedTokens = gm.cachedContentTokenCount;
        if (Number.isFinite(gm.candidatesTokenCount)) acc.outputTokens = gm.candidatesTokenCount;
        if (Number.isFinite(gm.thoughtsTokenCount)) acc.thoughtTokens = gm.thoughtsTokenCount;
        if (Number.isFinite(gm.totalTokenCount)) acc.totalTokens = gm.totalTokenCount;
        acc.provider = 'google';
        return;
    }
    const u = obj.usage ?? obj.message?.usage;
    if (u && typeof u === 'object') {
        if (Number.isFinite(u.prompt_tokens)) acc.promptTokens = u.prompt_tokens;
        if (Number.isFinite(u.input_tokens)) acc.promptTokens = u.input_tokens;
        if (Number.isFinite(u.completion_tokens)) acc.outputTokens = u.completion_tokens;
        if (Number.isFinite(u.output_tokens)) acc.outputTokens = u.output_tokens;
        if (Number.isFinite(u.prompt_tokens_details?.cached_tokens)) acc.cachedTokens = u.prompt_tokens_details.cached_tokens;
        if (Number.isFinite(u.prompt_cache_hit_tokens)) acc.cachedTokens = u.prompt_cache_hit_tokens;
        if (Number.isFinite(u.cache_read_input_tokens)) acc.cachedTokens = u.cache_read_input_tokens;
        if (Number.isFinite(u.completion_tokens_details?.reasoning_tokens)) acc.thoughtTokens = u.completion_tokens_details.reasoning_tokens;
        if (Number.isFinite(u.total_tokens)) acc.totalTokens = u.total_tokens;
        acc.provider = 'openai_compat';
    }
}

async function consumeClonedResponse(response, record) {
    const acc = { promptTokens: null, cachedTokens: 0, outputTokens: null, thoughtTokens: 0, totalTokens: null, provider: null };
    const contentType = response.headers.get('content-type') || '';

    try {
        if (contentType.includes('application/json')) {
            const json = await response.json();
            extractUsageFromChunk(json, acc);
        } else if (response.body) {
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                let nl;
                while ((nl = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.slice(0, nl).trim();
                    buffer = buffer.slice(nl + 1);
                    if (!line.startsWith('data:')) continue;
                    const payload = line.slice(5).trim();
                    if (!payload || payload === '[DONE]') continue;
                    try { extractUsageFromChunk(JSON.parse(payload), acc); } catch {}
                }
            }
            if (buffer.trim().startsWith('data:')) {
                const payload = buffer.trim().slice(5).trim();
                if (payload && payload !== '[DONE]') {
                    try { extractUsageFromChunk(JSON.parse(payload), acc); } catch {}
                }
            }
        }
    } catch (err) {
        console.debug('[rp-studio] cloned SSE reader ended:', err?.message ?? err);
    }

    record.finishedAt = Date.now();
    record.elapsedMs = record.finishedAt - record.startedAt;
    if (acc.promptTokens !== null) {
        record.usage = acc;
        record.cost = estimateCost(record.model, acc);

        // Persist strictly numeric usage record to global ledger (covers swipes, retries, quiet calls, deleted msgs!)
        bridgeApi.recordUsage({
            ts: record.finishedAt,
            model: record.model,
            source: record.source,
            type: record.type,
            promptTokens: acc.promptTokens,
            cachedTokens: acc.cachedTokens ?? 0,
            thoughtTokens: acc.thoughtTokens ?? 0,
            outputTokens: acc.outputTokens ?? 0,
            elapsedMs: record.elapsedMs,
        }).catch(() => {});

        // Also record deleted/ephemeral compact calls into current chat's numeric session ops
        // so the bottom composer bar and session diagnostics reflect real total spend.
        if (record.type === 'compact') {
            const ctxNow = getContext();
            if (ctxNow?.chatId && ctxNow.chatId === record.chatId) {
                appendSessionOpTelemetry({
                    kind: 'compact',
                    ts: record.finishedAt,
                    model: record.model,
                    source: record.source,
                    elapsedMs: record.elapsedMs,
                    usage: record.usage,
                    cost: record.cost,
                    meta: record.meta ?? null,
                }, ctxNow).catch(() => {});
            }
        }

        if (record.type !== 'quiet' && !record.suppressAttach) {
            if (lastCompletedPromptTokens !== null) {
                record.promptDelta = acc.promptTokens - lastCompletedPromptTokens;
            }
            record.prevModel = lastCompletedModel;
            lastCompletedPromptTokens = acc.promptTokens;
            lastCompletedModel = record.model;
        }
    }
    if (record.type !== 'quiet' && !record.suppressAttach) {
        latestCompletedRecord = record;
        notifyTelemetry(record);
        tryAttachToRenderedMessage(record);
    }
}

export function fmtK(n) {
    if (!Number.isFinite(n)) return '-';
    return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function fmtUsd(v) {
    if (!Number.isFinite(v)) return '';
    return v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(3)}`;
}

function showPrefixPopup(telemetry) {
    const p = telemetry?.prefixDiff;
    const u = telemetry?.usage;
    const c = telemetry?.cost;
    const hitPct = u?.promptTokens ? Math.round(((u.cachedTokens ?? 0) / u.promptTokens) * 100) : null;

    const panel = document.createElement('div');
    panel.className = 'rps-modal';
    panel.innerHTML = `
        <div class="rps-section">
            <h4>本次请求缓存与思考统计</h4>
            <div>模型：<code>${escapeHtml(telemetry?.model ?? 'unknown')}</code>（通道：<code>${escapeHtml(telemetry?.source ?? 'unknown')}</code>）</div>
            <div>耗时：${telemetry?.elapsedMs ? (telemetry.elapsedMs / 1000).toFixed(1) + 's' : '-'}</div>
            ${u ? `
                <div>输入总计：<b>${u.promptTokens.toLocaleString()}</b>（命中缓存：<b>${(u.cachedTokens ?? 0).toLocaleString()}</b> / <b>${hitPct ?? 0}%</b>，未命中：<b>${Math.max(0, u.promptTokens - (u.cachedTokens ?? 0)).toLocaleString()}</b>）</div>
                <div>思考 Thinking：<b>${(u.thoughtTokens ?? 0).toLocaleString()}</b> · 正文输出：<b>${(u.outputTokens ?? 0).toLocaleString()}</b></div>
            ` : `<div class="rps-hint">未检测到 usageMetadata（请确认酒馆已开启 Streaming 流式输出）。</div>`}
            ${c ? `
                <div>预估费用（${escapeHtml(c.modelLabel)}）：<b>${fmtUsd(c.total)}</b>（未命中输入 ${fmtUsd(c.inputCost)} + 缓存输入 ${fmtUsd(c.cachedCost)} + 输出与思考 ${fmtUsd(c.outputCost)}；缓存本轮省下 <b>${fmtUsd(c.saved)}</b>）</div>
            ` : ''}
        </div>
        <div class="rps-section">
            <h4>客户端前缀稳定性诊断</h4>
            <div>${escapeHtml(p?.detail ?? '无前缀对比数据')}</div>
            ${p?.status === 'broken' ? `
                <div class="rps-hint">上轮第 ${p.divergeIndex} 块（${escapeHtml(p.prevLabel)}）：</div>
                <pre style="white-space:pre-wrap;font-size:11.5px;max-height:100px;overflow:auto">${escapeHtml(p.prevPreview)}</pre>
                <div class="rps-hint">本轮第 ${p.divergeIndex} 块（${escapeHtml(p.currLabel)}）：</div>
                <pre style="white-space:pre-wrap;font-size:11.5px;max-height:100px;overflow:auto">${escapeHtml(p.currPreview)}</pre>
                <div class="rps-hint">排查提示：若此处出现分叉，通常说明触发了自动总结、滑动窗口截断，或顶部存在动态变更的世界书/宏。</div>
            ` : `<div class="rps-hint">若前缀一致但命中率掉到 0%，一般为服务端缓存 TTL 过期（间隔太久）或未到最低缓存长度。</div>`}
        </div>
    `;
    new Popup(panel, POPUP_TYPE.TEXT, '', { wide: true, okButton: '关闭', allowVerticalScrolling: true }).show();
}

export function renderBadgeForMessage(messageId) {
    const context = getContext();
    const message = context?.chat?.[messageId];
    if (!message || message.is_user) return;
    const mesEl = document.querySelector(`.mes[mesid="${messageId}"]`);
    if (!mesEl) return;

    const existing = mesEl.querySelector('.rps-badge');
    const swipeId = message.swipe_id;
    const telemetry = message.swipe_info?.[swipeId]?.extra?.rp_telemetry ?? message.extra?.rp_telemetry;

    if (!telemetry) {
        existing?.remove();
        return;
    }

    const badge = existing ?? document.createElement('div');
    badge.className = 'rps-badge';
    const u = telemetry.usage;
    const c = telemetry.cost;
    const p = telemetry.prefixDiff;

    const parts = [];
    if (u && Number.isFinite(u.promptTokens) && u.promptTokens > 0) {
        const hitPct = Math.round(((u.cachedTokens ?? 0) / u.promptTokens) * 100);
        const cls = hitPct >= 75 ? 'rps-good' : hitPct >= 30 ? 'rps-warn' : 'rps-bad';
        parts.push(`<span class="rps-pill ${cls}">缓存 ${hitPct}% (${fmtK(u.cachedTokens)}/${fmtK(u.promptTokens)})</span>`);
        if (u.thoughtTokens > 0) parts.push(`<span class="rps-pill">思考 ${fmtK(u.thoughtTokens)}</span>`);
        if (Number.isFinite(u.outputTokens)) parts.push(`<span class="rps-pill">输出 ${fmtK(u.outputTokens)}</span>`);
        if (c) parts.push(`<span class="rps-pill">约 ${fmtUsd(c.total)}</span>`);
    } else {
        parts.push(`<span class="rps-pill rps-muted">无 usage（需开流式）</span>`);
    }

    if (p) {
        const dropped = Number.isFinite(telemetry.promptDelta) && telemetry.promptDelta < -1500;
        const icon = dropped
            ? `⚠️ 上下文裁剪 (${fmtK(telemetry.promptDelta)})`
            : p.status === 'broken' ? '⚠️ 前缀变动' : p.status === 'stable' ? '✓ 前缀稳' : '• 首轮';
        const pCls = dropped || p.status === 'broken' ? 'rps-bad' : p.status === 'stable' ? 'rps-good' : 'rps-muted';
        parts.push(`<button type="button" class="rps-prefix-btn ${pCls}" title="查看缓存与前缀诊断">${icon}</button>`);
    }

    badge.innerHTML = parts.join('<span class="rps-muted">·</span>');
    badge.querySelector('.rps-prefix-btn')?.addEventListener('click', event => {
        event.stopPropagation();
        showPrefixPopup(telemetry);
    });

    if (!existing) {
        const target = mesEl.querySelector('.mes_block');
        if (target) target.appendChild(badge);
    }
}

export function renderAllBadges() {
    const context = getContext();
    if (!Array.isArray(context?.chat)) return;
    for (let i = 0; i < context.chat.length; i++) {
        renderBadgeForMessage(i);
    }
}

function tryAttachToRenderedMessage(record) {
    if (!record || record.attached || record.type === 'quiet' || record.suppressAttach) return;
    const context = getContext();
    if (!context || context.chatId !== record.chatId) return;
    const lastIdx = context.chat.length - 1;
    if (lastIdx < 0) return;
    if (Number.isInteger(record.minAttachFloor) && lastIdx < record.minAttachFloor) return;
    const mes = context.chat[lastIdx];
    if (!mes || mes.is_user) return;

    const payload = {
        model: record.model,
        prevModel: record.prevModel ?? null,
        source: record.source,
        elapsedMs: record.elapsedMs,
        usage: record.usage ?? null,
        promptDelta: record.promptDelta ?? null,
        cost: record.cost ?? null,
        prefixDiff: record.prefixDiff ?? null,
        ts: record.finishedAt ?? Date.now(),
    };
    mes.extra ??= {};
    mes.extra.rp_telemetry = payload;
    if (Array.isArray(mes.swipe_info) && Number.isInteger(mes.swipe_id)) {
        mes.swipe_info[mes.swipe_id] ??= {};
        mes.swipe_info[mes.swipe_id].extra ??= {};
        mes.swipe_info[mes.swipe_id].extra.rp_telemetry = payload;
    }
    record.attached = true;
    renderBadgeForMessage(lastIdx);
    saveChatConditional().catch(() => {});
}

export function getSessionOpsTelemetry(context = getContext()) {
    const raw = context?.chatMetadata?.[OPS_META_KEY];
    return Array.isArray(raw) ? raw : [];
}

export async function appendSessionOpTelemetry(opRecord, context = getContext()) {
    if (!context?.chatMetadata || !opRecord) return null;
    const usage = opRecord.usage ? {
        promptTokens: Math.max(0, Math.trunc(Number(opRecord.usage.promptTokens) || 0)),
        cachedTokens: Math.max(0, Math.trunc(Number(opRecord.usage.cachedTokens) || 0)),
        thoughtTokens: Math.max(0, Math.trunc(Number(opRecord.usage.thoughtTokens) || 0)),
        outputTokens: Math.max(0, Math.trunc(Number(opRecord.usage.outputTokens) || 0)),
        totalTokens: Math.max(0, Math.trunc(Number(opRecord.usage.totalTokens) || 0)),
    } : null;
    if (!usage || (usage.promptTokens === 0 && usage.outputTokens === 0 && usage.thoughtTokens === 0)) {
        return null;
    }

    const entry = {
        kind: opRecord.kind === 'recall' ? 'recall' : 'compact',
        ts: Math.trunc(Number(opRecord.ts) || Date.now()),
        model: String(opRecord.model ?? ''),
        source: String(opRecord.source ?? ''),
        elapsedMs: Math.max(0, Math.trunc(Number(opRecord.elapsedMs) || 0)),
        usage,
        cost: opRecord.cost ? {
            modelLabel: String(opRecord.cost.modelLabel ?? ''),
            total: Number(opRecord.cost.total) || 0,
            inputCost: Number(opRecord.cost.inputCost) || 0,
            cachedCost: Number(opRecord.cost.cachedCost) || 0,
            outputCost: Number(opRecord.cost.outputCost) || 0,
            saved: Number(opRecord.cost.saved) || 0,
        } : estimateCost(opRecord.model, usage),
        meta: opRecord.meta && typeof opRecord.meta === 'object' ? opRecord.meta : null,
    };

    const existing = getSessionOpsTelemetry(context);
    const dedupe = `${entry.kind}|${entry.ts}|${entry.usage.promptTokens}|${entry.usage.outputTokens}`;
    if (existing.some(e => `${e.kind}|${e.ts}|${e.usage?.promptTokens}|${e.usage?.outputTokens}` === dedupe)) {
        return entry;
    }

    const next = [...existing, entry].slice(-MAX_SESSION_OPS);
    context.chatMetadata[OPS_META_KEY] = next;
    context.chatMetadata.tainted = true;
    notifyTelemetry({ type: entry.kind, usage: entry.usage, cost: entry.cost, ts: entry.ts });
    await context.saveMetadata().catch(() => {});
    return entry;
}

export function getSessionTelemetryTimeline(context = getContext()) {
    const chat = context?.chat ?? [];
    const rows = [];
    let prevTs = null;
    let prevPrompt = null;
    let prevModel = null;

    for (let i = 0; i < chat.length; i++) {
        const m = chat[i];
        if (!m || m.is_user) continue;
        const t = m.swipe_info?.[m.swipe_id]?.extra?.rp_telemetry ?? m.extra?.rp_telemetry;
        if (!t) continue;

        const u = t.usage ?? null;
        const pt = u?.promptTokens ?? null;
        const ct = u?.cachedTokens ?? 0;
        const hitPct = pt && pt > 0 ? Math.round((ct / pt) * 100) : null;
        const gapSec = prevTs && t.ts ? Math.max(0, Math.round((t.ts - prevTs) / 1000)) : null;
        const promptDelta = pt !== null && prevPrompt !== null ? pt - prevPrompt : null;
        const modelChanged = Boolean(prevModel && t.model && prevModel !== t.model);
        const isFirst = rows.length === 0;
        const pStatus = t.prefixDiff?.status ?? '-';

        let diagnosis = '正常命中';
        let causeKey = 'ok';
        let level = 'good';

        if (isFirst) {
            diagnosis = '首轮冷启动';
            causeKey = 'first';
            level = 'muted';
        } else if (modelChanged && (hitPct ?? 0) < 20) {
            diagnosis = `切模型 (${prevModel} → ${t.model})`;
            causeKey = 'model_switch';
            level = 'warn';
        } else if (promptDelta !== null && promptDelta < -1500 && (hitPct ?? 0) < 20) {
            diagnosis = `上下文裁剪/归档 (${fmtK(promptDelta)})`;
            causeKey = 'pruned';
            level = 'bad';
        } else if ((hitPct ?? 0) < 10) {
            if (pStatus === 'broken') {
                diagnosis = `客户端前缀分叉 (${t.prefixDiff?.charMatchPct ?? 0}%)`;
                causeKey = 'prefix_broken';
                level = 'bad';
            } else if (gapSec !== null && gapSec >= 1800) {
                diagnosis = `长间隔超时 (${Math.round(gapSec / 60)}分钟)`;
                causeKey = 'idle_timeout';
                level = 'warn';
            } else {
                diagnosis = 'AI Studio 节点漂移/冷启动';
                causeKey = 'server_miss';
                level = 'warn';
            }
        } else if (hitPct !== null && hitPct < 85) {
            diagnosis = pStatus === 'broken' ? '局部前缀变动' : '尾部变动/部分命中';
            causeKey = 'partial';
            level = 'warn';
        }

        rows.push({
            floor: i,
            ts: t.ts ?? null,
            gapSec,
            model: t.model ?? '',
            promptTokens: pt,
            promptDelta,
            cachedTokens: ct,
            hitPct,
            thoughtTokens: u?.thoughtTokens ?? 0,
            outputTokens: u?.outputTokens ?? 0,
            inputCost: t.cost?.inputCost ?? 0,
            cachedCost: t.cost?.cachedCost ?? 0,
            outputCost: t.cost?.outputCost ?? 0,
            costTotal: t.cost?.total ?? 0,
            savedTotal: t.cost?.saved ?? 0,
            prefixStatus: pStatus,
            diagnosis,
            causeKey,
            level,
        });

        if (t.ts) prevTs = t.ts;
        if (pt !== null) prevPrompt = pt;
        if (t.model) prevModel = t.model;
    }

    return rows;
}

export function getSessionTelemetrySummary(context = getContext()) {
    const rows = getSessionTelemetryTimeline(context);
    const opsRaw = getSessionOpsTelemetry(context);
    let promptTotal = 0;
    let cachedTotal = 0;
    let thoughtTotal = 0;
    let outputTotal = 0;
    let chatCostTotal = 0;
    let chatSavedTotal = 0;
    let brokenPrefixes = 0;
    const missCauses = { pruned: 0, prefix_broken: 0, idle_timeout: 0, server_miss: 0, model_switch: 0 };

    for (const r of rows) {
        if (r.promptTokens) promptTotal += r.promptTokens;
        cachedTotal += r.cachedTokens ?? 0;
        thoughtTotal += r.thoughtTokens ?? 0;
        outputTotal += r.outputTokens ?? 0;
        chatCostTotal += r.costTotal ?? 0;
        chatSavedTotal += r.savedTotal ?? 0;
        if (r.causeKey === 'pruned' || r.causeKey === 'prefix_broken') brokenPrefixes++;
        if (Object.hasOwn(missCauses, r.causeKey)) missCauses[r.causeKey]++;
    }

    let compactCount = 0;
    let compactCost = 0;
    let compactSaved = 0;
    let recallCount = 0;
    let recallCost = 0;
    let recallSaved = 0;
    let opsPromptTotal = 0;
    let opsCachedTotal = 0;
    let opsThoughtTotal = 0;
    let opsOutputTotal = 0;

    const opRows = opsRaw.map(op => {
        const u = op.usage ?? {};
        const pt = u.promptTokens ?? 0;
        const ct = u.cachedTokens ?? 0;
        const hitPct = pt > 0 ? Math.round((ct / pt) * 100) : null;
        const costTotal = op.cost?.total ?? 0;
        const savedTotal = op.cost?.saved ?? 0;
        opsPromptTotal += pt;
        opsCachedTotal += ct;
        opsThoughtTotal += u.thoughtTokens ?? 0;
        opsOutputTotal += u.outputTokens ?? 0;
        if (op.kind === 'recall') {
            recallCount++;
            recallCost += costTotal;
            recallSaved += savedTotal;
        } else {
            compactCount++;
            compactCost += costTotal;
            compactSaved += savedTotal;
        }
        const rangeTag = op.meta?.startFloor && op.meta?.endFloor
            ? ` #${op.meta.startFloor}~#${op.meta.endFloor}`
            : '';
        const modeTag = op.meta?.mode === 'cache_reuse'
            ? '·热缓存复用'
            : op.meta?.mode === 'full_text'
                ? '·完整原文'
                : '';
        return {
            isOp: true,
            kind: op.kind,
            floorLabel: op.kind === 'recall' ? '🔍 闪回' : '📦 压缩',
            ts: op.ts ?? null,
            gapSec: null,
            model: op.model ?? '',
            promptTokens: pt,
            promptDelta: null,
            cachedTokens: ct,
            hitPct,
            thoughtTokens: u.thoughtTokens ?? 0,
            outputTokens: u.outputTokens ?? 0,
            costTotal,
            savedTotal,
            prefixStatus: '-',
            diagnosis: op.kind === 'recall'
                ? '无痕闪回原楼层（临时轮已清理）'
                : `大幕压缩草案${rangeTag}${modeTag}`,
            causeKey: op.kind,
            level: hitPct !== null && hitPct < 15 ? 'warn' : 'muted',
        };
    });

    const opsCostTotal = compactCost + recallCost;
    const opsSavedTotal = compactSaved + recallSaved;
    const costTotal = chatCostTotal + opsCostTotal;
    const savedTotal = chatSavedTotal + opsSavedTotal;

    const combinedRows = [...rows, ...opRows].sort((a, b) => {
        const ta = Number(a.ts) || 0;
        const tb = Number(b.ts) || 0;
        if (ta !== tb) return ta - tb;
        return (a.isOp ? 1 : 0) - (b.isOp ? 1 : 0);
    });

    return {
        turns: rows.length,
        promptTotal,
        cachedTotal,
        hitRate: promptTotal > 0 ? Math.round((cachedTotal / promptTotal) * 100) : null,
        thoughtTotal,
        outputTotal,
        allPromptTotal: promptTotal + opsPromptTotal,
        allCachedTotal: cachedTotal + opsCachedTotal,
        allThoughtTotal: thoughtTotal + opsThoughtTotal,
        allOutputTotal: outputTotal + opsOutputTotal,
        chatCostTotal,
        chatSavedTotal,
        opsCount: opRows.length,
        compactCount,
        compactCost,
        compactSaved,
        recallCount,
        recallCost,
        recallSaved,
        opsCostTotal,
        opsSavedTotal,
        costTotal,
        savedTotal,
        brokenPrefixes,
        missCauses,
        rows,
        opRows,
        combinedRows,
    };
}

export function initTelemetry() {
    if (installed) return;
    installed = true;

    const nativeFetch = window.fetch.bind(window);
    window.fetch = async function rpsFetchWrapper(input, init) {
        const url = typeof input === 'string' ? input : input?.url ?? '';
        const method = (init?.method ?? input?.method ?? 'GET').toUpperCase();

        if (method === 'POST' && GENERATE_URL_RE.test(url) && typeof init?.body === 'string') {
            let payload = null;
            try { payload = JSON.parse(init.body); } catch {}
            const chatId = getContext()?.chatId ?? null;

            let reqRecord = null;
            const isQuiet = Boolean(payload && payload.type === 'quiet');
            const startedAt = Date.now();
            if (payload) {
                const customTag = window.__rpsNextTelemetryTag || null;
                const customMeta = window.__rpsNextTelemetryMeta || null;
                reqRecord = {
                    chatId,
                    type: customTag || payload.type || 'normal',
                    meta: customMeta,
                    model: payload.model ?? '',
                    source: payload.chat_completion_source ?? '',
                    startedAt,
                    prefixDiff: null,
                    attached: false,
                    suppressAttach: Boolean(window.__rpsSuppressTelemetryAttach),
                    minAttachFloor: payload.type === 'swipe'
                        ? Math.max(0, (getContext()?.chat?.length ?? 1) - 1)
                        : (getContext()?.chat?.length ?? 0),
                };
                if (!isQuiet) inFlightRecord = reqRecord;
            }

            const response = await nativeFetch(input, init);
            if (payload && reqRecord && !isQuiet && !reqRecord.suppressAttach) {
                if (lastPrefixChatId !== chatId) {
                    lastPrefixBlocks = null;
                    lastPrefixChatId = chatId;
                }
                const catgodFinal = window.__catgodFinalSentPayload;
                const effectivePayload = (catgodFinal && Number(catgodFinal.at) >= startedAt)
                    ? catgodFinal
                    : payload;
                const blocks = buildPrefixBlocks(effectivePayload);
                reqRecord.prefixDiff = comparePrefix(lastPrefixBlocks, blocks);
                lastPrefixBlocks = blocks;
            }
            if (response.ok && reqRecord) {
                try {
                    consumeClonedResponse(response.clone(), reqRecord);
                } catch (e) {
                    console.warn('[rp-studio] clone stream error:', e);
                }
            }
            return response;
        }

        return nativeFetch(input, init);
    };

    const { eventSource, eventTypes } = getContext();
    eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, messageId => {
        if (latestCompletedRecord && !latestCompletedRecord.attached) {
            tryAttachToRenderedMessage(latestCompletedRecord);
        } else {
            renderBadgeForMessage(messageId);
        }
    });
    eventSource.on(eventTypes.GENERATION_ENDED, () => {
        if (latestCompletedRecord && !latestCompletedRecord.attached) {
            tryAttachToRenderedMessage(latestCompletedRecord);
        }
    });
    eventSource.on(eventTypes.MESSAGE_SWIPED, renderBadgeForMessage);
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        lastPrefixBlocks = null;
        lastPrefixChatId = getContext()?.chatId ?? null;
        lastCompletedPromptTokens = null;
        lastCompletedModel = null;
        inFlightRecord = null;
        latestCompletedRecord = null;
        setTimeout(renderAllBadges, 140);
    });

    setTimeout(renderAllBadges, 200);
}
