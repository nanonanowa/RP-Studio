import fs from 'node:fs/promises';
import path from 'node:path';

const LEDGER_FILENAME = 'rp-studio-usage.jsonl';

// USD per 1M tokens (aligned with frontend telemetry.js)
export const MODEL_PRICING = [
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

export function computeCost(model, promptTokens, cachedTokens, thoughtTokens, outputTokens) {
    const rate = MODEL_PRICING.find(r => r.match.test(String(model ?? '')));
    if (!rate) {
        return { known: false, modelLabel: model || 'unknown', inputCost: 0, cachedCost: 0, outputCost: 0, totalCost: 0, savedCost: 0 };
    }
    const pt = Math.max(0, Number(promptTokens) || 0);
    const ct = Math.min(pt, Math.max(0, Number(cachedTokens) || 0));
    const uncached = Math.max(0, pt - ct);
    const outTotal = Math.max(0, Number(outputTokens) || 0) + Math.max(0, Number(thoughtTokens) || 0);
    const inputCost = (uncached / 1e6) * rate.input;
    const cachedCost = (ct / 1e6) * rate.cached;
    const outputCost = (outTotal / 1e6) * rate.output;
    const totalCost = inputCost + cachedCost + outputCost;
    const uncachedEq = (pt / 1e6) * rate.input + outputCost;
    return {
        known: true,
        modelLabel: rate.label,
        inputCost,
        cachedCost,
        outputCost,
        totalCost,
        savedCost: Math.max(0, uncachedEq - totalCost),
    };
}

function ledgerPath(dirs) {
    return path.resolve(dirs.root, LEDGER_FILENAME);
}

function dedupeKey(rec) {
    return `${rec.ts}|${rec.model}|${rec.promptTokens}|${rec.cachedTokens}|${rec.outputTokens}|${rec.thoughtTokens}`;
}

function normalizeRecord(raw) {
    const ts = Number(raw?.ts);
    const promptTokens = Math.max(0, Math.trunc(Number(raw?.promptTokens) || 0));
    const cachedTokens = Math.min(promptTokens, Math.max(0, Math.trunc(Number(raw?.cachedTokens) || 0)));
    const thoughtTokens = Math.max(0, Math.trunc(Number(raw?.thoughtTokens) || 0));
    const outputTokens = Math.max(0, Math.trunc(Number(raw?.outputTokens) || 0));
    if (!Number.isFinite(ts) || ts <= 0 || (promptTokens === 0 && outputTokens === 0 && thoughtTokens === 0)) {
        return null;
    }
    const model = String(raw?.model ?? 'unknown').trim() || 'unknown';
    const source = String(raw?.source ?? '').trim();
    const type = String(raw?.type ?? 'normal').trim() || 'normal';
    const elapsedMs = Number.isFinite(Number(raw?.elapsedMs)) ? Math.max(0, Math.trunc(Number(raw.elapsedMs))) : 0;
    const cost = computeCost(model, promptTokens, cachedTokens, thoughtTokens, outputTokens);

    return {
        ts: Math.trunc(ts),
        model,
        source,
        type,
        promptTokens,
        cachedTokens,
        thoughtTokens,
        outputTokens,
        elapsedMs,
        inputCost: Number(cost.inputCost.toFixed(6)),
        cachedCost: Number(cost.cachedCost.toFixed(6)),
        outputCost: Number(cost.outputCost.toFixed(6)),
        totalCost: Number(cost.totalCost.toFixed(6)),
        savedCost: Number(cost.savedCost.toFixed(6)),
    };
}

async function readAllRecords(dirs) {
    const fp = ledgerPath(dirs);
    let raw;
    try {
        raw = await fs.readFile(fp, 'utf8');
    } catch {
        return [];
    }
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
            const parsed = JSON.parse(line);
            const norm = normalizeRecord(parsed);
            if (norm) out.push(norm);
        } catch {}
    }
    return out;
}

export async function appendUsageRecord(dirs, payload) {
    const rec = normalizeRecord(payload);
    if (!rec) throw new Error('无效的用量记录数据。');
    const fp = ledgerPath(dirs);
    await fs.mkdir(path.dirname(fp), { recursive: true });
    await fs.appendFile(fp, JSON.stringify(rec) + '\n', 'utf8');
    return { recorded: true, record: rec };
}

async function walkJsonlFiles(dir, out = []) {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            await walkJsonlFiles(full, out);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
            out.push(full);
        }
    }
    return out;
}

/**
 * Scan SillyTavern chats for numeric `rp_telemetry` records ONLY (never storing or returning message text)
 * and backfill any missing entries into rp-studio-usage.jsonl without duplicating existing rows.
 */
export async function backfillUsageFromChats(dirs) {
    const existing = await readAllRecords(dirs);
    const seen = new Set(existing.map(dedupeKey));
    const toAppend = [];

    const chatFiles = await walkJsonlFiles(path.resolve(dirs.chats));
    let filesScanned = 0;

    for (const file of chatFiles) {
        let raw;
        try {
            raw = await fs.readFile(file, 'utf8');
        } catch {
            continue;
        }
        filesScanned++;
        const lines = raw.split(/\r?\n/);
        for (let i = 1; i < lines.length; i++) {
            const line = lines[i];
            if (!line || !line.includes('rp_telemetry')) continue;
            let msg;
            try {
                msg = JSON.parse(line);
            } catch {
                continue;
            }
            if (!msg || msg.is_user) continue;

            // Collect telemetry from every swipe + message extra (deduplicated by timestamp & token tuple)
            const candidates = [];
            if (Array.isArray(msg.swipe_info)) {
                for (const si of msg.swipe_info) {
                    if (si?.extra?.rp_telemetry) candidates.push(si.extra.rp_telemetry);
                }
            }
            if (msg.extra?.rp_telemetry) candidates.push(msg.extra.rp_telemetry);

            for (const t of candidates) {
                const u = t?.usage;
                if (!u) continue;
                const rec = normalizeRecord({
                    ts: t.ts,
                    model: t.model,
                    source: t.source,
                    type: 'backfill',
                    promptTokens: u.promptTokens,
                    cachedTokens: u.cachedTokens,
                    thoughtTokens: u.thoughtTokens,
                    outputTokens: u.outputTokens,
                    elapsedMs: t.elapsedMs,
                });
                if (!rec) continue;
                const key = dedupeKey(rec);
                if (seen.has(key)) continue;
                seen.add(key);
                toAppend.push(rec);
            }
        }
    }

    if (toAppend.length > 0) {
        toAppend.sort((a, b) => a.ts - b.ts);
        const fp = ledgerPath(dirs);
        await fs.mkdir(path.dirname(fp), { recursive: true });
        await fs.appendFile(fp, toAppend.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    }

    return {
        files_scanned: filesScanned,
        added: toAppend.length,
        total_records: existing.length + toAppend.length,
    };
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

function formatBucketKey(ts, groupBy) {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = pad2(d.getMonth() + 1);
    const day = pad2(d.getDate());
    const hr = pad2(d.getHours());
    if (groupBy === 'hour') return `${y}-${m}-${day} ${hr}:00`;
    if (groupBy === 'month') return `${y}-${m}`;
    return `${y}-${m}-${day}`;
}

function makeEmptyAgg() {
    return {
        calls: 0,
        promptTokens: 0,
        cachedTokens: 0,
        thoughtTokens: 0,
        outputTokens: 0,
        inputCost: 0,
        cachedCost: 0,
        outputCost: 0,
        totalCost: 0,
        savedCost: 0,
    };
}

function addToAgg(agg, r) {
    agg.calls++;
    agg.promptTokens += r.promptTokens;
    agg.cachedTokens += r.cachedTokens;
    agg.thoughtTokens += r.thoughtTokens;
    agg.outputTokens += r.outputTokens;
    agg.inputCost += r.inputCost;
    agg.cachedCost += r.cachedCost;
    agg.outputCost += r.outputCost;
    agg.totalCost += r.totalCost;
    agg.savedCost += r.savedCost;
}

function finalizeAgg(agg) {
    return {
        ...agg,
        hitRate: agg.promptTokens > 0 ? Math.round((agg.cachedTokens / agg.promptTokens) * 100) : null,
        inputCost: Number(agg.inputCost.toFixed(6)),
        cachedCost: Number(agg.cachedCost.toFixed(6)),
        outputCost: Number(agg.outputCost.toFixed(6)),
        totalCost: Number(agg.totalCost.toFixed(6)),
        savedCost: Number(agg.savedCost.toFixed(6)),
    };
}

function resolveRangeBounds(preset, startMs, endMs) {
    const now = new Date();
    const nowMs = now.getTime();
    if (preset === 'today') {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
        return { fromMs: start, toMs: nowMs, defaultGroup: 'hour' };
    }
    if (preset === '24h') {
        return { fromMs: nowMs - 24 * 3600 * 1000, toMs: nowMs, defaultGroup: 'hour' };
    }
    if (preset === '7d') {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6, 0, 0, 0, 0).getTime();
        return { fromMs: start, toMs: nowMs, defaultGroup: 'day' };
    }
    if (preset === '30d') {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29, 0, 0, 0, 0).getTime();
        return { fromMs: start, toMs: nowMs, defaultGroup: 'day' };
    }
    if (preset === 'month') {
        const start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).getTime();
        return { fromMs: start, toMs: nowMs, defaultGroup: 'day' };
    }
    if (preset === 'custom') {
        const from = Number(startMs) || 0;
        const to = Number(endMs) || nowMs;
        const spanHours = (to - from) / (3600 * 1000);
        return { fromMs: from, toMs: to, defaultGroup: spanHours <= 72 ? 'hour' : spanHours <= 24 * 90 ? 'day' : 'month' };
    }
    // 'all'
    return { fromMs: 0, toMs: nowMs + 86400 * 1000, defaultGroup: 'day' };
}

export async function queryUsageSummary(dirs, { preset = '7d', group_by = 'auto', start_ms = null, end_ms = null } = {}) {
    const all = await readAllRecords(dirs);
    // Deduplicate in memory in case a client retries
    const seen = new Set();
    const records = [];
    for (const r of all) {
        const k = dedupeKey(r);
        if (seen.has(k)) continue;
        seen.add(k);
        records.push(r);
    }
    records.sort((a, b) => a.ts - b.ts);

    const { fromMs, toMs, defaultGroup } = resolveRangeBounds(preset, start_ms, end_ms);
    const effectiveGroup = ['hour', 'day', 'month'].includes(group_by) ? group_by : defaultGroup;

    const filtered = records.filter(r => r.ts >= fromMs && r.ts <= toMs);
    const totals = makeEmptyAgg();
    const bucketMap = new Map();
    const modelMap = new Map();

    for (const r of filtered) {
        addToAgg(totals, r);

        const bk = formatBucketKey(r.ts, effectiveGroup);
        if (!bucketMap.has(bk)) bucketMap.set(bk, makeEmptyAgg());
        addToAgg(bucketMap.get(bk), r);

        const mk = r.model || 'unknown';
        if (!modelMap.has(mk)) modelMap.set(mk, makeEmptyAgg());
        addToAgg(modelMap.get(mk), r);
    }

    const buckets = [...bucketMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([period, agg]) => ({ period, ...finalizeAgg(agg) }));

    const byModel = [...modelMap.entries()]
        .map(([model, agg]) => ({ model, ...finalizeAgg(agg) }))
        .sort((a, b) => b.totalCost - a.totalCost);

    return {
        preset,
        group_by: effectiveGroup,
        from_ms: fromMs,
        to_ms: toMs,
        total_ledger_records: records.length,
        totals: finalizeAgg(totals),
        buckets,
        by_model: byModel,
    };
}

export async function exportUsageCsv(dirs, opts = {}) {
    const summary = await queryUsageSummary(dirs, opts);
    const header = 'period,calls,prompt_tokens,cached_tokens,hit_rate_pct,thought_tokens,output_tokens,input_cost_usd,cached_cost_usd,output_cost_usd,total_cost_usd,saved_cost_usd';
    const rows = summary.buckets.map(b => [
        b.period,
        b.calls,
        b.promptTokens,
        b.cachedTokens,
        b.hitRate ?? 0,
        b.thoughtTokens,
        b.outputTokens,
        b.inputCost,
        b.cachedCost,
        b.outputCost,
        b.totalCost,
        b.savedCost,
    ].join(','));
    return {
        filename: `rp-studio-usage-${summary.preset}-${summary.group_by}.csv`,
        csv: [header, ...rows].join('\n') + '\n',
        row_count: rows.length,
    };
}
