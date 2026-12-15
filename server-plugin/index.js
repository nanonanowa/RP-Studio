import fs from 'node:fs/promises';
import path from 'node:path';
import {
    createCardWorkspace,
    createWorldbook,
    deleteWorkspaceFile,
    gitCommit,
    gitDiff,
    gitLog,
    gitRollback,
    listCards,
    listRepos,
    listWorkspaceFiles,
    listWorlds,
    packCard,
    patchWorkspaceFile,
    readWorkspaceFile,
    resolveReposBaseDir,
    searchWorkspace,
    unpackCard,
    validateWorkspace,
    writeWorkspaceFile,
} from './lib/repo-manager.js';
import { inspectChatIndex, listChats, readChatFloors, recallArchivedFloors, searchChat } from './lib/chat-reader.js';
import {
    browseRefDir,
    findRefFiles,
    grepRefs,
    listRefRoots,
    outlineRefFile,
    readRefSlice,
} from './lib/ref-library.js';
import {
    appendUsageRecord,
    backfillUsageFromChats,
    exportUsageCsv,
    queryUsageSummary,
} from './lib/usage-ledger.js';

export const info = {
    id: 'rp-studio-bridge',
    name: 'RP Studio Bridge',
    description: 'Git-backed SillyTavern card/worldbook/script workspaces, chat swipe/OOC inspection, and configurable read-only reference library.',
};

const CONFIG_FILENAME = 'rp-studio-config.json';

function defaultConfig() {
    return {
        reposDir: '',
        referenceRoots: [],
    };
}

async function loadConfig(dirs) {
    const fp = path.join(dirs.root, CONFIG_FILENAME);
    try {
        const parsed = JSON.parse(await fs.readFile(fp, 'utf8'));
        return {
            reposDir: typeof parsed.reposDir === 'string' ? parsed.reposDir : '',
            referenceRoots: Array.isArray(parsed.referenceRoots) ? parsed.referenceRoots : [],
        };
    } catch {
        return defaultConfig();
    }
}

async function saveConfig(dirs, next) {
    const sanitizedRoots = [];
    const seenIds = new Set();
    for (const item of Array.isArray(next?.referenceRoots) ? next.referenceRoots : []) {
        const id = String(item?.id ?? '').trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
        const p = String(item?.path ?? '').trim();
        if (!id || !p || seenIds.has(id)) continue;
        seenIds.add(id);
        sanitizedRoots.push({ id, path: p, enabled: item.enabled !== false });
    }
    const clean = {
        reposDir: typeof next?.reposDir === 'string' ? next.reposDir.trim() : '',
        referenceRoots: sanitizedRoots,
    };
    const fp = path.join(dirs.root, CONFIG_FILENAME);
    await fs.writeFile(fp, JSON.stringify(clean, null, 2) + '\n', 'utf8');
    return clean;
}

/**
 * Execute a named AI agent tool safely.
 * NOTE: `pack_card` and `git_rollback` are intentionally EXCLUDED from AI tools;
 * writing back to live SillyTavern files MUST be triggered explicitly by the user via UI buttons!
 */
export async function executeAgentTool(dirs, config, toolName, args = {}) {
    switch (toolName) {
        // Card workspace tools
        case 'list_cards': return listCards(dirs);
        case 'list_worlds': return listWorlds(dirs);
        case 'list_repos': return listRepos(dirs, config);
        case 'create_worldbook': return createWorldbook(dirs, config, args);
        case 'list_files': return listWorkspaceFiles(dirs, config, args);
        case 'read_file': return readWorkspaceFile(dirs, config, args);
        case 'search_workspace': return searchWorkspace(dirs, config, args);
        case 'patch_file': return patchWorkspaceFile(dirs, config, args);
        case 'write_file': return writeWorkspaceFile(dirs, config, args);
        case 'delete_file': return deleteWorkspaceFile(dirs, config, args);
        case 'validate_workspace': return validateWorkspace(dirs, config, args);
        case 'git_diff': return gitDiff(dirs, config, args);

        // Chat trajectory tools (read-only)
        case 'list_chats': return listChats(dirs, args);
        case 'inspect_chat_index': return inspectChatIndex(dirs, args);
        case 'search_chat': return searchChat(dirs, args);
        case 'read_chat_floors': return readChatFloors(dirs, args);
        case 'recall_chat_floors': return recallArchivedFloors(dirs, args);

        // Reference library tools (read-only, user-configured roots)
        case 'list_ref_roots': return listRefRoots(config);
        case 'browse_ref_dir': return browseRefDir(config, args);
        case 'find_ref_files': return findRefFiles(config, args);
        case 'grep_refs': return grepRefs(config, args);
        case 'outline_ref_file': return outlineRefFile(config, args);
        case 'read_ref_slice': return readRefSlice(config, args);

        default:
            throw new Error(`未知或未授权的工具: ${toolName}`);
    }
}

function wrap(handler) {
    return async (req, res) => {
        try {
            const dirs = req.user?.directories;
            if (!dirs?.root) {
                return res.status(401).json({ ok: false, error: '未获取到用户目录上下文，请刷新登录状态。' });
            }
            const config = await loadConfig(dirs);
            const result = await handler(req, dirs, config);
            return res.json({ ok: true, data: result });
        } catch (error) {
            return res.status(400).json({
                ok: false,
                error: error?.message || String(error),
                validation: error?.validation ?? undefined,
            });
        }
    };
}

export async function init(router) {
    router.get('/health', wrap(async (_req, dirs, config) => ({
        plugin: info.id,
        version: '1.0.0',
        repos_dir: resolveReposBaseDir(dirs, config),
        reference_roots_count: config.referenceRoots.length,
    })));

    router.get('/config', wrap(async (_req, dirs, config) => ({
        ...config,
        effectiveReposDir: resolveReposBaseDir(dirs, config),
    })));

    router.post('/config', wrap(async (req, dirs) => {
        const saved = await saveConfig(dirs, req.body ?? {});
        return {
            ...saved,
            effectiveReposDir: resolveReposBaseDir(dirs, saved),
        };
    }));

    // Unified AI tool execution endpoint (safe subset: cannot directly overwrite live ST files!)
    router.post('/tool', wrap(async (req, dirs, config) => {
        const { tool, args } = req.body ?? {};
        if (typeof tool !== 'string' || !tool.trim()) {
            throw new Error('缺少 tool 名称。');
        }
        return executeAgentTool(dirs, config, tool.trim(), args ?? {});
    }));

    // Explicit user UI endpoints (including unpack, create, pack, commit, rollback)
    router.get('/cards', wrap((_req, dirs) => listCards(dirs)));
    router.get('/worlds', wrap((_req, dirs) => listWorlds(dirs)));
    router.post('/repo/list', wrap((_req, dirs, config) => listRepos(dirs, config)));
    router.post('/repo/unpack', wrap((req, dirs, config) => unpackCard(dirs, config, req.body)));
    router.post('/repo/create', wrap((req, dirs, config) => createCardWorkspace(dirs, config, req.body)));
    router.post('/repo/create-worldbook', wrap((req, dirs, config) => createWorldbook(dirs, config, req.body)));
    router.post('/repo/files', wrap((req, dirs, config) => listWorkspaceFiles(dirs, config, req.body)));
    router.post('/repo/read', wrap((req, dirs, config) => readWorkspaceFile(dirs, config, req.body)));
    router.post('/repo/diff', wrap((req, dirs, config) => gitDiff(dirs, config, req.body)));
    router.post('/repo/log', wrap((req, dirs, config) => gitLog(dirs, config, req.body)));
    router.post('/repo/commit', wrap((req, dirs, config) => gitCommit(dirs, config, req.body)));
    router.post('/repo/rollback', wrap((req, dirs, config) => gitRollback(dirs, config, req.body)));
    router.post('/repo/validate', wrap((req, dirs, config) => validateWorkspace(dirs, config, req.body)));
    router.post('/repo/pack', wrap((req, dirs, config) => packCard(dirs, config, req.body)));

    // Reference library browsing/testing for UI
    router.post('/refs/roots', wrap((_req, _dirs, config) => listRefRoots(config)));
    router.post('/refs/browse', wrap((req, _dirs, config) => browseRefDir(config, req.body)));

    // Global token & cost usage ledger (strictly numeric metadata, zero chat text!)
    router.post('/usage/record', wrap((req, dirs) => appendUsageRecord(dirs, req.body)));
    router.post('/usage/backfill', wrap((_req, dirs) => backfillUsageFromChats(dirs)));
    router.post('/usage/query', wrap((req, dirs) => queryUsageSummary(dirs, req.body)));
    router.post('/usage/export-csv', wrap((req, dirs) => exportUsageCsv(dirs, req.body)));

    // Archived floor hybrid recall endpoint (used by ephemeral rp-recall & manual search in /compact UI)
    router.post('/chats/recall', wrap((req, dirs) => recallArchivedFloors(dirs, req.body)));
}

export async function exit() {
    // Nothing persistent to tear down
}
