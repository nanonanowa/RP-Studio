import fs from 'node:fs/promises';
import path from 'node:path';

function sanitizeSingleSegment(name, label = '文件名') {
    const clean = String(name ?? '').trim();
    if (!clean || clean.includes('/') || clean.includes('\\') || clean === '.' || clean === '..' || clean.includes('\0')) {
        throw new Error(`非法的${label}: ${name}`);
    }
    return clean;
}

function avatarToChatDir(chatsRoot, avatar) {
    const safeAvatar = sanitizeSingleSegment(avatar, '角色卡名');
    const stem = safeAvatar.replace(/\.png$/i, '');
    return path.join(chatsRoot, stem);
}

function clip(text, max = 60) {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
}

const SUSPECTED_OOC_RE = /(?:^|\s)(?:[\(（]\s*(?:ooc|导演|作者|旁白|提示|修改|重写|重来|注意)|\/(?:sys|comment)|【(?:导演|ooc|修改|提示|讨论)|ooc\s*[:：])/i;

function looksLikeOoc(msg) {
    if (!msg) return false;
    if (msg.extra?.rp_folded) return true;
    const text = String(msg.mes ?? '').trim();
    if (!text) return false;
    if (SUSPECTED_OOC_RE.test(text)) return true;
    // Short meta-feedback patterns often used in Chinese RP chat mode
    if (msg.is_user && text.length <= 160 && /(?:重写|重跑|重来|太急|太快|太直白|不够|语气|人设|节奏|味道|心理描写|聊一下|讨论一下|出戏|ooc)/i.test(text)) {
        return true;
    }
    return false;
}

async function loadChatMessages(chatsRoot, avatar, chatFile) {
    const dir = avatarToChatDir(chatsRoot, avatar);
    let safeFile = sanitizeSingleSegment(chatFile, '聊天文件名');
    if (!safeFile.endsWith('.jsonl')) safeFile = `${safeFile}.jsonl`;
    const full = path.join(dir, safeFile);
    const raw = await fs.readFile(full, 'utf8');
    const lines = raw.split(/\r?\n/).filter(l => l.trim());
    if (lines.length === 0) return { header: {}, messages: [] };
    const header = JSON.parse(lines[0]);
    const messages = lines.slice(1).map(l => JSON.parse(l));
    return { header, messages };
}

export async function listChats(dirs, { avatar } = {}) {
    const dir = avatarToChatDir(dirs.chats, avatar);
    let entries;
    try {
        entries = await fs.readdir(dir);
    } catch {
        return { avatar, chats: [] };
    }

    const jsonls = entries.filter(f => f.endsWith('.jsonl'));
    const chats = [];
    for (const file of jsonls) {
        const full = path.join(dir, file);
        const st = await fs.stat(full).catch(() => null);
        if (!st) continue;
        // Count non-empty lines quickly (header + messages)
        const raw = await fs.readFile(full, 'utf8').catch(() => '');
        const lineCount = raw ? raw.split(/\r?\n/).filter(l => l.trim()).length : 0;
        chats.push({
            chat_file: file,
            floors: Math.max(0, lineCount - 1),
            kb: Math.max(1, Math.round(st.size / 1024)),
            updated_at: new Date(st.mtimeMs).toISOString(),
            mtime_ms: st.mtimeMs,
        });
    }
    chats.sort((a, b) => b.mtime_ms - a.mtime_ms);
    return {
        avatar,
        chats: chats.map(({ mtime_ms, ...rest }) => rest),
    };
}

/**
 * Lightweight chat radar: finds multi-swipe floors, starred floors, folded OOC floors,
 * suspected OOC discussion turns, and periodic floor anchors without dumping full prose.
 */
export async function inspectChatIndex(dirs, { avatar, chat_file, anchor_step = 15 } = {}) {
    const { messages } = await loadChatMessages(dirs.chats, avatar, chat_file);
    const step = Math.max(5, Math.min(50, Number(anchor_step) || 15));

    const starredFloors = [];
    const multiSwipeFloors = [];
    const oocFloors = [];
    const anchors = [];

    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!m) continue;
        const role = m.is_user ? 'user' : 'assistant';
        const swipes = Array.isArray(m.swipes) ? m.swipes : null;
        const swipeCount = swipes ? swipes.length : 1;

        if (m.extra?.rp_star) {
            starredFloors.push({
                floor: i,
                role,
                note: m.extra.rp_star_note || '',
                preview: clip(m.mes, 70),
            });
        }

        if (!m.is_user && swipeCount > 1) {
            multiSwipeFloors.push({
                floor: i,
                swipe_count: swipeCount,
                selected_swipe: Number.isInteger(m.swipe_id) ? m.swipe_id : 0,
                lengths: swipes.map(s => String(s ?? '').length),
                preview: clip(m.mes, 65),
            });
        }

        if (looksLikeOoc(m)) {
            oocFloors.push({
                floor: i,
                role,
                folded: Boolean(m.extra?.rp_folded),
                preview: clip(m.mes, 75),
            });
        }

        if (i === 0 || i === messages.length - 1 || i % step === 0) {
            anchors.push({
                floor: i,
                role,
                hidden: Boolean(m.is_system),
                preview: clip(m.mes, 55),
            });
        }
    }

    return {
        avatar,
        chat_file,
        total_floors: messages.length,
        starred_floors: starredFloors,
        multi_swipe_floors: multiSwipeFloors,
        suspected_ooc_floors: oocFloors.slice(0, 80),
        ooc_truncated: oocFloors.length > 80,
        anchors,
    };
}

export async function searchChat(dirs, { avatar, chat_file, query, search_swipes = true, max_matches = 25 } = {}) {
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) throw new Error('query 不能为空。');
    const limit = Math.min(60, Math.max(1, Number(max_matches) || 25));
    const { messages } = await loadChatMessages(dirs.chats, avatar, chat_file);

    const matches = [];
    for (let i = 0; i < messages.length && matches.length < limit; i++) {
        const m = messages[i];
        if (!m) continue;
        const role = m.is_user ? 'user' : 'assistant';

        const textsToCheck = [];
        if (search_swipes && Array.isArray(m.swipes) && m.swipes.length > 1) {
            m.swipes.forEach((s, idx) => {
                textsToCheck.push({
                    swipe_index: idx,
                    is_selected: idx === (m.swipe_id ?? 0),
                    text: String(s ?? ''),
                });
            });
        } else {
            textsToCheck.push({
                swipe_index: Number.isInteger(m.swipe_id) ? m.swipe_id : 0,
                is_selected: true,
                text: String(m.mes ?? ''),
            });
        }

        for (const item of textsToCheck) {
            if (matches.length >= limit) break;
            const pos = item.text.toLowerCase().indexOf(q);
            if (pos !== -1) {
                const s = Math.max(0, pos - 60);
                const e = Math.min(item.text.length, pos + q.length + 140);
                matches.push({
                    floor: i,
                    role,
                    swipe_index: item.swipe_index,
                    is_selected: item.is_selected,
                    snippet: item.text.slice(s, e),
                });
            }
        }
    }

    return {
        avatar,
        chat_file,
        query,
        match_count: matches.length,
        truncated: matches.length >= limit,
        matches,
    };
}

export async function readChatFloors(dirs, { avatar, chat_file, start = 0, end = 10, include_swipes = true } = {}) {
    const { messages } = await loadChatMessages(dirs.chats, avatar, chat_file);
    const s = Math.max(0, Number(start) || 0);
    const maxSpan = 25;
    const requestedEnd = Number.isFinite(Number(end)) ? Number(end) : s + 10;
    const e = Math.min(messages.length - 1, Math.min(requestedEnd, s + maxSpan - 1));

    const floors = [];
    for (let i = s; i <= e; i++) {
        const m = messages[i];
        if (!m) continue;
        const entry = {
            floor: i,
            role: m.is_user ? 'user' : 'assistant',
            name: m.name ?? '',
            hidden: Boolean(m.is_system),
            starred: Boolean(m.extra?.rp_star),
            star_note: m.extra?.rp_star_note || undefined,
            folded_ooc: Boolean(m.extra?.rp_folded),
            selected_swipe: Number.isInteger(m.swipe_id) ? m.swipe_id : 0,
            text: String(m.mes ?? ''),
        };
        if (include_swipes && Array.isArray(m.swipes) && m.swipes.length > 1) {
            entry.all_swipes = m.swipes.map((txt, idx) => ({
                swipe_index: idx,
                label: idx === 0 ? '初稿 swipe 0' : idx === entry.selected_swipe ? `最终选中 swipe ${idx}` : `备选 swipe ${idx}`,
                is_selected: idx === entry.selected_swipe,
                text: String(txt ?? ''),
            }));
        }
        floors.push(entry);
    }

    return {
        avatar,
        chat_file,
        total_floors: messages.length,
        showing: `${s}-${Math.max(s, e)}`,
        floors,
    };
}

function extractSearchTerms(queries) {
    const rawList = Array.isArray(queries) ? queries : (typeof queries === 'string' ? [queries] : []);
    const primary = new Set();
    const bigrams = new Set();

    for (const raw of rawList) {
        const cleaned = String(raw ?? '').trim().toLowerCase();
        if (!cleaned) continue;
        const parts = cleaned.split(/[\s,，、；;|/]+/).filter(Boolean);
        for (const p of parts) {
            if (p.length >= 2) primary.add(p);
            const cjkOnly = p.replace(/[^\u4e00-\u9fff]/g, '');
            if (cjkOnly.length >= 3) {
                for (let i = 0; i <= cjkOnly.length - 2; i++) {
                    bigrams.add(cjkOnly.slice(i, i + 2));
                }
            }
        }
    }
    return {
        primary: [...primary].slice(0, 16),
        bigrams: [...bigrams].filter(bg => !primary.has(bg)).slice(0, 24),
    };
}

function countOccurrences(haystack, needle) {
    if (!needle) return 0;
    let count = 0;
    let pos = 0;
    while ((pos = haystack.indexOf(needle, pos)) !== -1) {
        count++;
        pos += needle.length;
    }
    return count;
}

/**
 * Hybrid 1-shot archived floor recall:
 * 1) Explicit floor coordinate ranges `floors: [[start, end], ...]` (from `#17-#19` tags in the 6-column archive)
 * 2) Multi-query IDF / BM25-style weighted scoring + CJK 2-gram fallback + automatic ±1 Q&A window expansion!
 */
export async function recallArchivedFloors(dirs, {
    avatar,
    chat_file,
    max_floor = null,
    floors = [],
    queries = [],
    max_windows = 3,
    max_chars = 4200,
} = {}) {
    const { messages } = await loadChatMessages(dirs.chats, avatar, chat_file);
    if (messages.length === 0) {
        return { avatar, chat_file, matched_ranges: [], blocks: [], total_chars: 0 };
    }

    const upperBound = max_floor !== null && max_floor !== undefined && Number.isFinite(Number(max_floor))
        ? Math.min(messages.length - 1, Math.max(0, Math.trunc(Number(max_floor))))
        : messages.length - 1;

    const intervals = [];

    if (Array.isArray(floors)) {
        for (const item of floors.slice(0, 5)) {
            if (Array.isArray(item) && item.length >= 1) {
                const s = Math.max(0, Math.min(upperBound, Math.trunc(Number(item[0]) || 0)));
                const eRaw = item.length >= 2 ? Math.trunc(Number(item[1]) || s) : s;
                const e = Math.max(s, Math.min(upperBound, Math.min(eRaw, s + 10)));
                intervals.push({ start: s, end: e, reason: `按坐标直取 #${s}-#${e}`, score: 1e6 });
            } else if (Number.isFinite(Number(item))) {
                const f = Math.max(0, Math.min(upperBound, Math.trunc(Number(item))));
                intervals.push({
                    start: Math.max(0, f - 1),
                    end: Math.min(upperBound, f + 1),
                    reason: `按坐标直取 #${f}(±1)`,
                    score: 1e6,
                });
            }
        }
    }

    const { primary, bigrams } = extractSearchTerms(queries);
    const allTerms = [
        ...primary.map(t => ({ term: t, weight: 1.0 })),
        ...bigrams.map(t => ({ term: t, weight: 0.28 })),
    ];

    if (allTerms.length > 0 && upperBound >= 0) {
        const docs = [];
        let totalLen = 0;
        for (let i = 0; i <= upperBound; i++) {
            const text = String(messages[i]?.mes ?? '').toLowerCase();
            docs.push(text);
            totalLen += text.length;
        }
        const N = docs.length;
        const avgDl = Math.max(100, totalLen / Math.max(1, N));

        const termStats = allTerms.map(({ term, weight }) => {
            let df = 0;
            for (const d of docs) {
                if (d.includes(term)) df++;
            }
            const idf = df > 0 ? Math.log(1 + (N - df + 0.5) / (df + 0.5) + 1) : 0;
            return { term, weight, df, idf };
        }).filter(t => t.df > 0);

        const rawScores = new Float64Array(N);
        const matchedTermsPerFloor = Array.from({ length: N }, () => []);
        const k1 = 1.4;
        const b = 0.65;

        for (let i = 0; i < N; i++) {
            const d = docs[i];
            if (!d) continue;
            const dl = d.length;
            let s = 0;
            for (const ts of termStats) {
                const tf = countOccurrences(d, ts.term);
                if (tf === 0) continue;
                const normTf = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgDl)));
                s += ts.weight * ts.idf * normTf;
                if (ts.weight >= 1.0) matchedTermsPerFloor[i].push(ts.term);
            }
            const distinctHits = matchedTermsPerFloor[i].length;
            if (distinctHits >= 2) s *= (1 + 0.25 * (distinctHits - 1));
            rawScores[i] = s;
        }

        const smoothed = new Float64Array(N);
        for (let i = 0; i < N; i++) {
            const prev = i > 0 ? rawScores[i - 1] * 0.35 : 0;
            const next = i + 1 < N ? rawScores[i + 1] * 0.35 : 0;
            smoothed[i] = rawScores[i] + prev + next;
        }

        const ranked = [];
        for (let i = 0; i < N; i++) {
            if (smoothed[i] > 0) ranked.push({ floor: i, score: smoothed[i] });
        }
        ranked.sort((a, b) => b.score - a.score);

        const capWindows = Math.max(1, Math.min(5, Number(max_windows) || 3));
        const chosenCenters = [];
        for (const cand of ranked) {
            if (chosenCenters.length >= capWindows) break;
            if (chosenCenters.some(c => Math.abs(c - cand.floor) <= 2)) continue;
            if (intervals.some(iv => cand.floor >= iv.start && cand.floor <= iv.end)) continue;
            chosenCenters.push(cand.floor);
            const wStart = Math.max(0, cand.floor - 1);
            const wEnd = Math.min(upperBound, cand.floor + 1);
            const hits = new Set([
                ...(matchedTermsPerFloor[wStart] ?? []),
                ...(matchedTermsPerFloor[cand.floor] ?? []),
                ...(matchedTermsPerFloor[wEnd] ?? []),
            ]);
            intervals.push({
                start: wStart,
                end: wEnd,
                reason: `关键词匹配(${[...hits].slice(0, 4).join('/') || '联想匹配'})`,
                score: Number(cand.score.toFixed(2)),
            });
        }
    }

    intervals.sort((a, b) => b.score - a.score);
    const budget = Math.max(800, Math.min(16000, Number(max_chars) || 4200));
    const selected = [];
    let usedChars = 0;

    for (const iv of intervals) {
        let est = 0;
        for (let i = iv.start; i <= iv.end; i++) {
            est += String(messages[i]?.mes ?? '').length + 40;
        }
        if (selected.length > 0 && usedChars + est > budget) continue;
        selected.push(iv);
        usedChars += est;
    }

    selected.sort((a, b) => a.start - b.start);
    const merged = [];
    for (const iv of selected) {
        const last = merged.at(-1);
        if (last && iv.start <= last.end + 1) {
            last.end = Math.max(last.end, iv.end);
            last.reason = `${last.reason}; ${iv.reason}`;
        } else {
            merged.push({ ...iv });
        }
    }

    const blocks = [];
    let totalChars = 0;
    for (const iv of merged) {
        const floorItems = [];
        for (let i = iv.start; i <= iv.end; i++) {
            const m = messages[i];
            if (!m) continue;
            let text = String(m.mes ?? '').trim();
            const perFloorCap = Math.max(600, Math.floor(budget / Math.max(1, merged.length)));
            if (text.length > perFloorCap) {
                text = `${text.slice(0, perFloorCap)}…(该楼较长已截断)`;
            }
            totalChars += text.length;
            floorItems.push({
                floor: i,
                role: m.is_user ? 'user' : 'assistant',
                name: m.name ?? '',
                starred: Boolean(m.extra?.rp_star),
                star_note: m.extra?.rp_star_note || undefined,
                text,
            });
        }
        blocks.push({
            range: `#${iv.start}-#${iv.end}`,
            reason: iv.reason,
            floors: floorItems,
        });
    }

    return {
        avatar,
        chat_file,
        searched_up_to_floor: upperBound,
        matched_ranges: merged.map(m => `#${m.start}-#${m.end}`),
        total_chars: totalChars,
        blocks,
    };
}
