import { getRequestHeaders } from '/script.js';

const BASE = '/api/plugins/rp-studio-bridge';

async function request(method, endpoint, body) {
    const init = {
        method,
        headers: getRequestHeaders(),
        cache: 'no-store',
    };
    if (body !== undefined) {
        init.body = JSON.stringify(body);
    }
    const res = await fetch(`${BASE}${endpoint}`, init);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}

    if (res.status === 404) {
        throw new Error('未连接到后端插件 rp-studio-bridge。请确认 config.yaml 中 enableServerPlugins: true 并已重启 SillyTavern。');
    }
    if (!res.ok || !json?.ok) {
        const err = new Error(json?.error || `请求失败 (HTTP ${res.status}): ${text.slice(0, 200)}`);
        if (json?.validation) err.validation = json.validation;
        throw err;
    }
    return json.data;
}

export const bridgeApi = {
    health: () => request('GET', '/health'),
    getConfig: () => request('GET', '/config'),
    saveConfig: cfg => request('POST', '/config', cfg),

    listCards: () => request('GET', '/cards'),
    listWorlds: () => request('GET', '/worlds'),
    listRepos: () => request('POST', '/repo/list', {}),
    unpackCard: payload => request('POST', '/repo/unpack', payload),
    createCard: payload => request('POST', '/repo/create', payload),
    createWorldbook: payload => request('POST', '/repo/create-worldbook', payload),
    listFiles: repo_id => request('POST', '/repo/files', { repo_id }),
    readFile: payload => request('POST', '/repo/read', payload),
    gitDiff: repo_id => request('POST', '/repo/diff', { repo_id }),
    gitLog: (repo_id, limit = 20) => request('POST', '/repo/log', { repo_id, limit }),
    gitCommit: (repo_id, message) => request('POST', '/repo/commit', { repo_id, message }),
    gitRollback: (repo_id, commit = 'HEAD') => request('POST', '/repo/rollback', { repo_id, commit }),
    validateWorkspace: repo_id => request('POST', '/repo/validate', { repo_id }),
    packCard: (repo_id, commit_message = '') => request('POST', '/repo/pack', { repo_id, commit_message }),

    listRefRoots: () => request('POST', '/refs/roots', {}),
    browseRefDir: payload => request('POST', '/refs/browse', payload),

    recordUsage: payload => request('POST', '/usage/record', payload),
    backfillUsage: () => request('POST', '/usage/backfill', {}),
    queryUsage: payload => request('POST', '/usage/query', payload),
    exportUsageCsv: payload => request('POST', '/usage/export-csv', payload),

    recallChatFloors: payload => request('POST', '/chats/recall', payload),
    executeTool: (tool, args = {}) => request('POST', '/tool', { tool, args }),
};
