import fs from 'node:fs/promises';
import path from 'node:path';
import { extractOutline, isPlainTextFile, readPlainTextFile } from './text-io.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.DS_Store', '__MACOSX']);

function getEnabledRoots(config) {
    const roots = Array.isArray(config?.referenceRoots) ? config.referenceRoots : [];
    return roots.filter(r => r && r.enabled !== false && r.id && r.path);
}

/**
 * Strictly resolve a subpath inside a configured root, verifying realpath to block symlink escapes.
 */
async function resolveSandboxedPath(rootEntry, relSubpath = '') {
    const rootReal = await fs.realpath(path.resolve(rootEntry.path));
    const normalizedSub = String(relSubpath ?? '').replace(/^[/\\]+/, '');
    const candidate = normalizedSub ? path.resolve(rootReal, normalizedSub) : rootReal;
    if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
        throw new Error(`路径越界：${relSubpath}`);
    }
    const targetReal = await fs.realpath(candidate);
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
        throw new Error(`符号链接越界：${relSubpath}`);
    }
    return { rootReal, targetReal };
}

function findRoot(config, rootId) {
    const enabled = getEnabledRoots(config);
    const found = enabled.find(r => r.id === rootId);
    if (!found) {
        throw new Error(`未找到已启用的参考目录 "${rootId}"。当前可用目录：${enabled.map(r => r.id).join(', ') || '(空，请在 RP Studio 设置中添加)'}`);
    }
    return found;
}

export async function listRefRoots(config) {
    const enabled = getEnabledRoots(config);
    const items = [];
    for (const r of enabled) {
        let readable = false;
        let topEntries = 0;
        try {
            const st = await fs.stat(path.resolve(r.path));
            if (st.isDirectory()) {
                readable = true;
                const names = await fs.readdir(path.resolve(r.path));
                topEntries = names.filter(n => !SKIP_DIRS.has(n)).length;
            }
        } catch {}
        items.push({ id: r.id, path: r.path, readable, top_entries: topEntries });
    }
    return { roots: items };
}

export async function browseRefDir(config, { root_id, subdir = '', max_entries = 100 } = {}) {
    const root = findRoot(config, root_id);
    const { rootReal, targetReal } = await resolveSandboxedPath(root, subdir);
    const st = await fs.stat(targetReal);
    if (!st.isDirectory()) {
        throw new Error(`目标不是文件夹: ${subdir}`);
    }

    const entries = await fs.readdir(targetReal, { withFileTypes: true });
    const limit = Math.min(300, Math.max(10, Number(max_entries) || 100));

    const dirs = [];
    const files = [];

    for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        const full = path.join(targetReal, entry.name);
        const rel = path.relative(rootReal, full).replace(/\\/g, '/');
        if (entry.isDirectory()) {
            let childCount = null;
            try {
                const sub = await fs.readdir(full);
                childCount = sub.filter(n => !SKIP_DIRS.has(n) && !n.startsWith('.')).length;
            } catch {}
            dirs.push({ name: entry.name, rel_path: rel, items: childCount });
        } else if (entry.isFile()) {
            const fst = await fs.stat(full).catch(() => null);
            const ext = path.extname(entry.name).toLowerCase();
            files.push({
                name: entry.name,
                rel_path: rel,
                ext,
                kb: fst ? Math.max(1, Math.round(fst.size / 1024)) : 0,
                supported_text: isPlainTextFile(entry.name),
            });
        }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

    const totalCount = dirs.length + files.length;
    const shownDirs = dirs.slice(0, limit);
    const remaining = Math.max(0, limit - shownDirs.length);
    const shownFiles = files.slice(0, remaining);

    return {
        root_id,
        subdir: path.relative(rootReal, targetReal).replace(/\\/g, '/'),
        total_entries: totalCount,
        truncated: totalCount > shownDirs.length + shownFiles.length,
        dirs: shownDirs,
        files: shownFiles,
    };
}

async function walkTextFiles(dir, rootReal, opts, acc) {
    if (acc.scanned >= opts.maxScan) return;
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (acc.scanned >= opts.maxScan || acc.done) return;
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue; // never traverse arbitrary symlinks during recursive walk
        if (entry.isDirectory()) {
            await walkTextFiles(full, rootReal, opts, acc);
        } else if (entry.isFile()) {
            acc.scanned++;
            const rel = path.relative(rootReal, full).replace(/\\/g, '/');
            await opts.onFile(full, rel);
        }
    }
}

export async function findRefFiles(config, { query, root_id = '', max_results = 50 } = {}) {
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) throw new Error('query 不能为空。');
    const limit = Math.min(150, Math.max(1, Number(max_results) || 50));
    const roots = root_id ? [findRoot(config, root_id)] : getEnabledRoots(config);

    const results = [];
    for (const root of roots) {
        let rootReal;
        try {
            rootReal = await fs.realpath(path.resolve(root.path));
        } catch {
            continue;
        }
        const acc = { scanned: 0, done: false };
        await walkTextFiles(rootReal, rootReal, {
            maxScan: 8000,
            onFile: async (full, rel) => {
                if (rel.toLowerCase().includes(q)) {
                    const st = await fs.stat(full).catch(() => null);
                    results.push({
                        root_id: root.id,
                        rel_path: rel,
                        kb: st ? Math.max(1, Math.round(st.size / 1024)) : 0,
                        supported_text: isPlainTextFile(full),
                    });
                    if (results.length >= limit) acc.done = true;
                }
            },
        }, acc);
        if (results.length >= limit) break;
    }

    return { query, count: results.length, truncated: results.length >= limit, results };
}

export async function grepRefs(config, { query, root_id = '', subpath = '', max_matches = 20 } = {}) {
    const q = String(query ?? '').trim();
    if (!q) throw new Error('query 不能为空。');
    const qLower = q.toLowerCase();
    const limit = Math.min(60, Math.max(1, Number(max_matches) || 20));
    const roots = root_id ? [findRoot(config, root_id)] : getEnabledRoots(config);

    const matches = [];
    let filesSearched = 0;

    async function searchSingleFile(rootId, full, rel) {
        if (!isPlainTextFile(full)) return;
        let decoded;
        try {
            decoded = await readPlainTextFile(full);
        } catch {
            return;
        }
        filesSearched++;
        const lines = decoded.text.split(/\r?\n/);
        for (let i = 0; i < lines.length && matches.length < limit; i++) {
            if (lines[i].toLowerCase().includes(qLower)) {
                const cStart = Math.max(0, i - 1);
                const cEnd = Math.min(lines.length - 1, i + 1);
                matches.push({
                    root_id: rootId,
                    rel_path: rel,
                    line: i + 1,
                    snippet: lines.slice(cStart, cEnd + 1).join('\n').slice(0, 380),
                });
            }
        }
    }

    for (const root of roots) {
        if (matches.length >= limit) break;
        let rootReal;
        let targetReal;
        try {
            ({ rootReal, targetReal } = await resolveSandboxedPath(root, root_id ? subpath : ''));
        } catch (err) {
            if (root_id) throw err;
            continue;
        }

        const st = await fs.stat(targetReal).catch(() => null);
        if (!st) continue;

        if (st.isFile()) {
            const rel = path.relative(rootReal, targetReal).replace(/\\/g, '/');
            await searchSingleFile(root.id, targetReal, rel);
        } else if (st.isDirectory()) {
            const acc = { scanned: 0, done: false };
            await walkTextFiles(targetReal, rootReal, {
                maxScan: 3000,
                onFile: async (full, rel) => {
                    await searchSingleFile(root.id, full, rel);
                    if (matches.length >= limit) acc.done = true;
                },
            }, acc);
        }
    }

    return {
        query,
        files_searched: filesSearched,
        match_count: matches.length,
        truncated: matches.length >= limit,
        matches,
    };
}

export async function outlineRefFile(config, { root_id, rel_path, max_headings = 200 } = {}) {
    const root = findRoot(config, root_id);
    const { targetReal } = await resolveSandboxedPath(root, rel_path);
    if (!isPlainTextFile(targetReal)) {
        throw new Error(`当前仅支持纯文本格式（${rel_path}）。`);
    }
    const { encoding, text, size } = await readPlainTextFile(targetReal);
    return {
        root_id,
        rel_path,
        encoding,
        kb: Math.max(1, Math.round(size / 1024)),
        ...extractOutline(text, Math.min(400, Number(max_headings) || 200)),
    };
}

export async function readRefSlice(config, { root_id, rel_path, start_line = 1, end_line = 150 } = {}) {
    const root = findRoot(config, root_id);
    const { targetReal } = await resolveSandboxedPath(root, rel_path);
    if (!isPlainTextFile(targetReal)) {
        throw new Error(`当前仅支持纯文本格式（${rel_path}）。`);
    }
    const { encoding, text } = await readPlainTextFile(targetReal);
    const lines = text.split(/\r?\n/);
    const start = Math.max(1, Number(start_line) || 1);
    const maxSpan = 300;
    const requestedEnd = Number(end_line) || (start + 149);
    const end = Math.min(lines.length, Math.min(requestedEnd, start + maxSpan - 1));
    const numbered = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`).join('\n');
    return {
        root_id,
        rel_path,
        encoding,
        total_lines: lines.length,
        showing: `${start}-${end}`,
        content: numbered,
    };
}
