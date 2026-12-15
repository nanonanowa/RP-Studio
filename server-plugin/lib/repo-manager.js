import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { createPlaceholderPng, readCardFromPng, writeCardToPng } from './png-card.js';

const PROSE_FIELDS = [
    ['description', 'description.md'],
    ['personality', 'personality.md'],
    ['scenario', 'scenario.md'],
    ['first_mes', 'first_mes.md'],
    ['mes_example', 'mes_example.md'],
    ['system_prompt', 'system_prompt.md'],
    ['post_history_instructions', 'post_history.md'],
    ['creator_notes', 'creator_notes.md'],
];

const TOP_MIRROR_FIELDS = ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'tags'];

function safeSlug(text, fallback = 'card') {
    const clean = String(text ?? '')
        .trim()
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/\s+/g, '_')
        .replace(/^\.+/, '')
        .slice(0, 60);
    return clean || fallback;
}

function sanitizeSingleSegment(name, label = '名称') {
    const clean = String(name ?? '').trim();
    if (!clean || clean.includes('/') || clean.includes('\\') || clean === '.' || clean === '..' || clean.includes('\0')) {
        throw new Error(`非法的${label}: ${name}`);
    }
    return clean;
}

async function exists(p) {
    try {
        await fs.access(p);
        return true;
    } catch {
        return false;
    }
}

async function ensureDir(p) {
    await fs.mkdir(p, { recursive: true });
}

function runGit(cwd, args) {
    const absCwd = path.resolve(cwd);
    return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
        cwd: absCwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        // Prevent Git from EVER walking upward into parent repos (e.g. SillyTavern/.git)!
        env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(absCwd) },
    }).trim();
}

function ensureGitRepo(ws, initialMessage = 'sync: initialize card workspace') {
    const absWs = path.resolve(ws);
    if (!fsSync.existsSync(path.join(absWs, '.git'))) {
        runGit(absWs, ['init']);
    }
    runGit(absWs, ['add', '-A']);
    const status = runGit(absWs, ['status', '--porcelain']);
    if (!status) return;
    try {
        runGit(absWs, ['commit', '-m', initialMessage]);
    } catch {
        runGit(absWs, ['config', 'user.name', 'rp-studio']);
        runGit(absWs, ['config', 'user.email', 'rp-studio@local']);
        runGit(absWs, ['commit', '-m', initialMessage]);
    }
}

function ensureOwnGitInitialized(ws) {
    const absWs = path.resolve(ws);
    if (!fsSync.existsSync(path.join(absWs, '.git'))) {
        ensureGitRepo(absWs, 'sync: initialize standalone card repo');
    }
}

function formatEntryMarkdown(metaObj, content) {
    return `---json\n${JSON.stringify(metaObj, null, 2)}\n---\n${String(content ?? '')}`;
}

export function parseEntryMarkdown(rawText, filePath = '') {
    const match = /^---json\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/m.exec(rawText);
    if (!match) {
        throw new Error(`世界书条目缺少 ---json 前置元数据块: ${filePath}`);
    }
    const meta = JSON.parse(match[1]);
    return { meta, content: match[2] };
}

function normalizeCardObject(raw) {
    if (raw?.data && typeof raw.data === 'object') return raw;
    return { spec: 'chara_card_v2', spec_version: '2.0', data: { ...raw } };
}

export function resolveReposBaseDir(dirs, config) {
    const custom = String(config?.reposDir ?? '').trim();
    return custom ? path.resolve(custom) : path.resolve(dirs.root, 'rp-studio-repos');
}

function resolveWorkspaceDir(dirs, config, repoId) {
    const safeId = sanitizeSingleSegment(repoId, '工作区 ID');
    const base = resolveReposBaseDir(dirs, config);
    const ws = path.resolve(base, safeId);
    if (!ws.startsWith(base + path.sep)) {
        throw new Error(`工作区路径越界: ${repoId}`);
    }
    return ws;
}

function assertInsideWorkspace(ws, relPath) {
    const root = path.resolve(ws);
    const resolved = path.resolve(root, String(relPath ?? ''));
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
        throw new Error(`路径越界（仅允许操作当前卡包工作区）: ${relPath}`);
    }
    const rel = path.relative(root, resolved).replace(/\\/g, '/');
    if (rel === '.rp-studio.json' || rel === '.git' || rel.startsWith('.git/') || rel.startsWith('.backups/')) {
        throw new Error(`受保护的系统路径不允许直接修改: ${rel}`);
    }
    return { resolved, rel };
}

async function writeWorldbookDir(targetDir, bookObj, isEmbedded) {
    const entriesDir = path.join(targetDir, 'entries');
    await ensureDir(entriesDir);

    if (await exists(entriesDir)) {
        for (const f of await fs.readdir(entriesDir)) {
            if (f.endsWith('.md')) await fs.unlink(path.join(entriesDir, f));
        }
    }

    const { entries, ...bookMeta } = bookObj ?? {};
    await fs.writeFile(
        path.join(targetDir, 'book.json'),
        JSON.stringify({ ...bookMeta, _embedded: isEmbedded }, null, 2) + '\n',
        'utf8',
    );

    const list = isEmbedded
        ? (Array.isArray(entries) ? entries.map((e, idx) => [String(e?.id ?? idx), e]) : [])
        : Object.entries(entries ?? {});

    for (const [key, entry] of list) {
        if (!entry || typeof entry !== 'object') continue;
        const { content, ...entryMeta } = entry;
        const uidPart = String(key).padStart(3, '0');
        const slug = safeSlug(entry.comment || entry.name || (entry.key?.[0] ?? entry.keys?.[0]), `entry_${uidPart}`);
        await fs.writeFile(
            path.join(entriesDir, `${uidPart}_${slug}.md`),
            formatEntryMarkdown({ _entryKey: key, ...entryMeta }, content ?? ''),
            'utf8',
        );
    }
}

async function readWorldbookDir(targetDir) {
    const bookJsonPath = path.join(targetDir, 'book.json');
    const bookMetaRaw = JSON.parse(await fs.readFile(bookJsonPath, 'utf8'));
    const isEmbedded = Boolean(bookMetaRaw._embedded);
    const { _embedded, ...bookMeta } = bookMetaRaw;

    const entriesDir = path.join(targetDir, 'entries');
    const files = (await exists(entriesDir))
        ? (await fs.readdir(entriesDir)).filter(f => f.endsWith('.md')).sort()
        : [];

    if (isEmbedded) {
        const entries = [];
        for (const f of files) {
            const { meta, content } = parseEntryMarkdown(await fs.readFile(path.join(entriesDir, f), 'utf8'), f);
            const { _entryKey, ...rest } = meta;
            entries.push({ ...rest, content });
        }
        return { ...bookMeta, entries };
    } else {
        const entries = {};
        let autoUid = 0;
        for (const f of files) {
            const { meta, content } = parseEntryMarkdown(await fs.readFile(path.join(entriesDir, f), 'utf8'), f);
            const { _entryKey, ...rest } = meta;
            let key = _entryKey !== undefined ? String(_entryKey) : (rest.uid !== undefined ? String(rest.uid) : null);
            while (key === null || Object.hasOwn(entries, key)) {
                key = String(autoUid++);
            }
            if (rest.uid === undefined && /^\d+$/.test(key)) rest.uid = Number(key);
            entries[key] = { ...rest, content };
        }
        return { ...bookMeta, entries };
    }
}

function normalizeTextForCompare(text) {
    return String(text ?? '').replace(/\r\n/g, '\n').trim();
}

function extractWorldbookEntriesList(bookObj) {
    const raw = bookObj?.entries;
    if (Array.isArray(raw)) return raw.filter(e => e && typeof e === 'object');
    if (raw && typeof raw === 'object') return Object.values(raw).filter(e => e && typeof e === 'object');
    return [];
}

/**
 * Determine whether PNG's embedded `data.character_book` is a redundant mirror/older snapshot
 * of the card's linked primary worldbook (`worlds/<extensions.world>.json`), so RP Studio can
 * safely manage a single source of truth without risking loss of unrelated embedded entries.
 */
function isEmbeddedMirroredByPrimary(embeddedBook, primaryWorldName, primaryWorldObj, cardName = '') {
    if (!embeddedBook || typeof embeddedBook !== 'object' || !primaryWorldObj || typeof primaryWorldObj !== 'object') {
        return false;
    }
    const embEntries = extractWorldbookEntriesList(embeddedBook);
    const priEntries = extractWorldbookEntriesList(primaryWorldObj);

    const embBodies = embEntries.map(e => normalizeTextForCompare(e.content)).filter(Boolean);
    if (embBodies.length === 0) return true;

    const priBodySet = new Set(priEntries.map(e => normalizeTextForCompare(e.content)).filter(Boolean));
    const exactBodyMatches = embBodies.filter(b => priBodySet.has(b)).length;
    if (exactBodyMatches === embBodies.length) {
        return true;
    }

    const embName = String(embeddedBook.name ?? '').trim();
    const priName = String(primaryWorldName ?? '').trim();
    const sameName = Boolean(
        priName && (
            embName === priName ||
            (!embName && cardName && priName === `${String(cardName).trim()}'s Lorebook`)
        ),
    );
    if (!sameName) return false;

    const priTitleSet = new Set(
        priEntries.map(e => normalizeTextForCompare(e.comment || e.name)).filter(Boolean),
    );
    const matchedEntries = embEntries.filter(e => {
        const body = normalizeTextForCompare(e.content);
        const title = normalizeTextForCompare(e.comment || e.name);
        return (body && priBodySet.has(body)) || (title && priTitleSet.has(title));
    }).length;

    return matchedEntries * 2 >= embEntries.length;
}

/**
 * Convert a SillyTavern `worlds/*.json` object into the Character Card V2/V3 `character_book` format
 * (matching SillyTavern's `src/endpoints/characters.js` `convertWorldInfoToCharacterBook`).
 */
export function convertWorldInfoToCharacterBook(name, worldObj) {
    const result = {
        name: String(name ?? ''),
        entries: [],
        extensions: structuredClone(worldObj?.extensions ?? {}),
    };
    const rawEntries = worldObj?.entries ?? {};
    const list = Array.isArray(rawEntries)
        ? rawEntries.map((entry, idx) => [String(entry?.uid ?? idx), entry])
        : Object.entries(rawEntries);

    for (const [index, entry] of list) {
        if (!entry || typeof entry !== 'object') continue;
        const uid = entry.uid !== undefined ? entry.uid : (/^\d+$/.test(index) ? Number(index) : index);
        const posNum = entry.position === 'before_char' ? 0 : entry.position === 'after_char' ? 1 : (entry.position ?? 1);
        const enabled = entry.disable !== undefined ? !entry.disable : (entry.enabled ?? true);
        const originalEntry = {
            id: uid,
            keys: Array.isArray(entry.key) ? entry.key : (Array.isArray(entry.keys) ? entry.keys : []),
            secondary_keys: Array.isArray(entry.keysecondary)
                ? entry.keysecondary
                : (Array.isArray(entry.secondary_keys) ? entry.secondary_keys : []),
            comment: entry.comment ?? '',
            content: entry.content ?? '',
            constant: Boolean(entry.constant),
            selective: Boolean(entry.selective),
            insertion_order: entry.order ?? entry.insertion_order ?? 100,
            enabled: Boolean(enabled),
            position: posNum == 0 ? 'before_char' : 'after_char',
            use_regex: entry.use_regex ?? true,
            ...(entry.name !== undefined ? { name: entry.name } : {}),
            extensions: {
                ...(entry.extensions && typeof entry.extensions === 'object' ? entry.extensions : {}),
                position: posNum,
                exclude_recursion: entry.excludeRecursion ?? false,
                display_index: entry.displayIndex ?? (typeof uid === 'number' ? uid : 0),
                probability: entry.probability ?? null,
                useProbability: entry.useProbability ?? false,
                depth: entry.depth ?? 4,
                selectiveLogic: entry.selectiveLogic ?? 0,
                outlet_name: entry.outletName ?? '',
                group: entry.group ?? '',
                group_override: entry.groupOverride ?? false,
                group_weight: entry.groupWeight ?? null,
                prevent_recursion: entry.preventRecursion ?? false,
                delay_until_recursion: entry.delayUntilRecursion ?? false,
                scan_depth: entry.scanDepth ?? null,
                match_whole_words: entry.matchWholeWords ?? null,
                use_group_scoring: entry.useGroupScoring ?? false,
                case_sensitive: entry.caseSensitive ?? null,
                automation_id: entry.automationId ?? '',
                role: entry.role ?? 0,
                vectorized: entry.vectorized ?? false,
                sticky: entry.sticky ?? null,
                cooldown: entry.cooldown ?? null,
                delay: entry.delay ?? null,
                match_persona_description: entry.matchPersonaDescription ?? false,
                match_character_description: entry.matchCharacterDescription ?? false,
                match_character_personality: entry.matchCharacterPersonality ?? false,
                match_character_depth_prompt: entry.matchCharacterDepthPrompt ?? false,
                match_scenario: entry.matchScenario ?? false,
                match_creator_notes: entry.matchCreatorNotes ?? false,
                triggers: entry.triggers ?? [],
                ignore_budget: entry.ignoreBudget ?? false,
            },
        };
        result.entries.push(originalEntry);
    }

    return result;
}

async function walkWorkspaceFiles(dir, root, out = []) {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        if (entry.name === '.git' || entry.name === '.backups' || entry.name === '.rp-studio.json') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            await walkWorkspaceFiles(full, root, out);
        } else if (entry.isFile()) {
            out.push(path.relative(root, full).replace(/\\/g, '/'));
        }
    }
    return out;
}

export async function listCards(dirs) {
    if (!(await exists(dirs.characters))) return { cards: [] };
    const files = (await fs.readdir(dirs.characters)).filter(f => f.toLowerCase().endsWith('.png')).sort();
    return { cards: files };
}

export async function listWorlds(dirs) {
    if (!(await exists(dirs.worlds))) return { worlds: [] };
    const files = (await fs.readdir(dirs.worlds))
        .filter(f => f.toLowerCase().endsWith('.json'))
        .map(f => f.slice(0, -5))
        .sort();
    return { worlds: files };
}

export async function listRepos(dirs, config) {
    const base = resolveReposBaseDir(dirs, config);
    if (!(await exists(base))) return { repos_dir: base, repos: [] };
    const names = await fs.readdir(base);
    const repos = [];
    for (const name of names.sort()) {
        const manifestPath = path.join(base, name, '.rp-studio.json');
        if (!(await exists(manifestPath))) continue;
        try {
            const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
            let dirty = false;
            try {
                const wsPath = path.join(base, name);
                if (fsSync.existsSync(path.join(wsPath, '.git'))) {
                    dirty = Boolean(runGit(wsPath, ['status', '--porcelain']));
                }
            } catch {}
            repos.push({
                repo_id: name,
                is_new: Boolean(manifest.isNew),
                avatar: manifest.avatarFilename,
                card_name: manifest.cardName || '',
                worlds: (manifest.syncedWorlds ?? []).map(w => w.name),
                mirror_primary_to_embedded: Boolean(manifest.mirrorPrimaryToEmbedded),
                dirty,
                updated_at: manifest.unpackedAt,
            });
        } catch {}
    }
    return { repos_dir: base, repos };
}

/**
 * Unpack an existing SillyTavern character PNG (+ embedded/primary/extra worldbooks + scripts) into a Git workspace.
 */
export async function unpackCard(dirs, config, { avatar, repo_id = '', extra_worlds = [] } = {}) {
    const safeAvatar = sanitizeSingleSegment(avatar, '角色卡文件名');
    const sourceCardPath = path.join(dirs.characters, safeAvatar);
    if (!(await exists(sourceCardPath))) {
        throw new Error(`找不到角色卡 PNG: ${safeAvatar}`);
    }

    const pngBuffer = await fs.readFile(sourceCardPath);
    const card = normalizeCardObject(readCardFromPng(pngBuffer));
    const data = card.data;

    const repoId = repo_id ? safeSlug(repo_id) : safeSlug(safeAvatar.replace(/\.png$/i, ''));
    const ws = resolveWorkspaceDir(dirs, config, repoId);

    await ensureDir(ws);
    await ensureDir(path.join(ws, 'card', 'alternate_greetings'));
    await ensureDir(path.join(ws, 'scripts'));
    await ensureDir(path.join(ws, 'taste'));
    await ensureDir(path.join(ws, 'worldbooks'));

    // 1. Prose fields
    const handledDataKeys = new Set(['alternate_greetings', 'character_book', 'extensions']);
    for (const [field, filename] of PROSE_FIELDS) {
        handledDataKeys.add(field);
        await fs.writeFile(path.join(ws, 'card', filename), String(data[field] ?? ''), 'utf8');
    }

    // 2. Alternate greetings
    const altDir = path.join(ws, 'card', 'alternate_greetings');
    for (const f of await fs.readdir(altDir)) {
        if (f.endsWith('.md')) await fs.unlink(path.join(altDir, f));
    }
    const alts = Array.isArray(data.alternate_greetings) ? data.alternate_greetings : [];
    for (let i = 0; i < alts.length; i++) {
        await fs.writeFile(path.join(altDir, `${String(i + 1).padStart(2, '0')}.md`), String(alts[i] ?? ''), 'utf8');
    }

    // 3. Card-scoped scripts (regex_scripts & tavern_helper)
    const ext = structuredClone(data.extensions ?? {});
    if (Object.hasOwn(ext, 'regex_scripts')) {
        await fs.writeFile(path.join(ws, 'scripts', 'regex_scripts.json'), JSON.stringify(ext.regex_scripts, null, 2) + '\n', 'utf8');
        delete ext.regex_scripts;
    }
    if (Object.hasOwn(ext, 'tavern_helper')) {
        await fs.writeFile(path.join(ws, 'scripts', 'tavern_helper.json'), JSON.stringify(ext.tavern_helper, null, 2) + '\n', 'utf8');
        delete ext.tavern_helper;
    }

    // 4. Card metadata
    const remainingData = {};
    for (const [k, v] of Object.entries(data)) {
        if (!handledDataKeys.has(k)) remainingData[k] = v;
    }
    const topExtra = {};
    for (const [k, v] of Object.entries(card)) {
        if (k !== 'data' && k !== 'spec' && k !== 'spec_version' && !TOP_MIRROR_FIELDS.includes(k)) {
            topExtra[k] = v;
        }
    }
    await fs.writeFile(
        path.join(ws, 'card', 'meta.json'),
        JSON.stringify({
            spec: card.spec ?? 'chara_card_v2',
            spec_version: card.spec_version ?? '2.0',
            data: remainingData,
            extensions: ext,
            top_extra: topExtra,
        }, null, 2) + '\n',
        'utf8',
    );

    // 5. Linked worldbooks (primary extensions.world + extra_worlds passed from ST world_info.charLore)
    const worldNames = new Set();
    if (ext.world && typeof ext.world === 'string') worldNames.add(ext.world);
    for (const w of Array.isArray(extra_worlds) ? extra_worlds : []) {
        if (typeof w === 'string' && w.trim()) worldNames.add(w.trim());
    }

    const syncedWorlds = [];
    let primaryWorldObj = null;
    let primaryWorldName = '';
    for (const worldName of worldNames) {
        const safeWorld = sanitizeSingleSegment(worldName, '世界书名称');
        const worldFile = path.join(dirs.worlds, `${safeWorld}.json`);
        if (await exists(worldFile)) {
            const worldObj = JSON.parse(await fs.readFile(worldFile, 'utf8'));
            const dirSlug = safeSlug(safeWorld, 'world');
            await writeWorldbookDir(path.join(ws, 'worldbooks', dirSlug), worldObj, false);
            const isPrimary = safeWorld === ext.world;
            if (isPrimary) {
                primaryWorldObj = worldObj;
                primaryWorldName = safeWorld;
            }
            syncedWorlds.push({ name: safeWorld, dir: dirSlug, bind: isPrimary ? 'primary' : 'extra' });
        }
    }

    // 6. Embedded worldbook (collapse into single primary source of truth when mirrored by primary linked worldbook)
    const embeddedDir = path.join(ws, 'worldbooks', '_embedded');
    let mirrorPrimaryToEmbedded = false;
    if (data.character_book && typeof data.character_book === 'object') {
        if (primaryWorldObj && isEmbeddedMirroredByPrimary(data.character_book, primaryWorldName, primaryWorldObj, data.name)) {
            mirrorPrimaryToEmbedded = true;
            await fs.rm(embeddedDir, { recursive: true, force: true });
        } else {
            await writeWorldbookDir(embeddedDir, data.character_book, true);
        }
    } else {
        await fs.rm(embeddedDir, { recursive: true, force: true });
    }

    // 7. Starter taste-anchors.md
    const tasteFile = path.join(ws, 'taste', 'taste-anchors.md');
    if (!(await exists(tasteFile))) {
        await fs.writeFile(
            tasteFile,
            `# ${data.name || '角色'} — Taste 审美与正反范例锚点\n\n> 记录从实际游玩记录与 OOC 讨论中提炼的审美偏好、节奏感、台词分寸与「不要写成 A / 要写成 B」对照示例。\n`,
            'utf8',
        );
    }

    // 8. Manifest & .gitignore
    const manifest = {
        version: 1,
        isNew: false,
        repoId,
        avatarFilename: safeAvatar,
        cardName: data.name ?? '',
        syncedWorlds,
        mirrorPrimaryToEmbedded,
        unpackedAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(ws, '.rp-studio.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    if (!(await exists(path.join(ws, '.gitignore')))) {
        await fs.writeFile(path.join(ws, '.gitignore'), '.backups/\n*.tmp\n', 'utf8');
    }

    ensureGitRepo(ws, `sync: unpack ${safeAvatar}`);
    return { repo_id: repoId, workspace_dir: ws, manifest };
}

/**
 * Create a brand-new character card Git workspace from scratch.
 */
export async function createCardWorkspace(dirs, config, { name, slug = '', description = '', first_mes = '' } = {}) {
    const cardName = String(name ?? '').trim();
    if (!cardName) throw new Error('新角色卡名称 name 不能为空。');
    const repoId = safeSlug(slug || cardName, `new_card_${Date.now().toString(36)}`);
    const ws = resolveWorkspaceDir(dirs, config, repoId);
    if (await exists(path.join(ws, '.rp-studio.json'))) {
        throw new Error(`工作区 "${repoId}" 已存在，请换一个 slug 或直接打开该工作区。`);
    }

    await ensureDir(path.join(ws, 'card', 'alternate_greetings'));
    await ensureDir(path.join(ws, 'scripts'));
    await ensureDir(path.join(ws, 'taste'));
    await ensureDir(path.join(ws, 'worldbooks'));

    for (const [field, filename] of PROSE_FIELDS) {
        const initVal = field === 'description' ? description : field === 'first_mes' ? first_mes : '';
        await fs.writeFile(path.join(ws, 'card', filename), String(initVal), 'utf8');
    }

    await fs.writeFile(
        path.join(ws, 'card', 'meta.json'),
        JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: cardName, creator: '', character_version: '1.0', tags: [] },
            extensions: {},
            top_extra: {},
        }, null, 2) + '\n',
        'utf8',
    );
    await fs.writeFile(path.join(ws, 'scripts', 'regex_scripts.json'), '[]\n', 'utf8');
    await fs.writeFile(
        path.join(ws, 'taste', 'taste-anchors.md'),
        `# ${cardName} — Taste 审美与正反范例锚点\n\n`,
        'utf8',
    );

    let avatarFilename = `${safeSlug(cardName)}.png`;
    if (await exists(path.join(dirs.characters, avatarFilename))) {
        avatarFilename = `${safeSlug(cardName)}_${Date.now().toString(36)}.png`;
    }

    const manifest = {
        version: 1,
        isNew: true,
        repoId,
        avatarFilename,
        cardName,
        syncedWorlds: [],
        unpackedAt: new Date().toISOString(),
    };
    await fs.writeFile(path.join(ws, '.rp-studio.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await fs.writeFile(path.join(ws, '.gitignore'), '.backups/\n*.tmp\n', 'utf8');

    ensureGitRepo(ws, `feat: create new card workspace ${cardName}`);
    return { repo_id: repoId, workspace_dir: ws, manifest };
}

/**
 * Create a brand-new linked or embedded worldbook inside a card workspace.
 */
export async function createWorldbook(dirs, config, { repo_id, name, bind_mode = 'primary' } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    const manifestPath = path.join(ws, '.rp-studio.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));

    if (bind_mode === 'embedded') {
        const embeddedDir = path.join(ws, 'worldbooks', '_embedded');
        if (await exists(path.join(embeddedDir, 'book.json'))) {
            throw new Error('卡内嵌入世界书 (_embedded) 已存在。');
        }
        await writeWorldbookDir(embeddedDir, { name: String(name || manifest.cardName || '卡内世界书'), entries: [], extensions: {} }, true);
        manifest.mirrorPrimaryToEmbedded = false;
        await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
        return { repo_id, worldbook: '_embedded', bind_mode: 'embedded', dir: 'worldbooks/_embedded' };
    }

    const safeName = sanitizeSingleSegment(name, '世界书名称');
    const dirSlug = safeSlug(safeName, 'world');
    const targetDir = path.join(ws, 'worldbooks', dirSlug);
    if (await exists(path.join(targetDir, 'book.json'))) {
        throw new Error(`工作区世界书 "${dirSlug}" 已存在。`);
    }

    await writeWorldbookDir(targetDir, { entries: {} }, false);

    manifest.syncedWorlds ??= [];
    if (!manifest.syncedWorlds.some(w => w.dir === dirSlug)) {
        manifest.syncedWorlds.push({ name: safeName, dir: dirSlug, bind: bind_mode === 'extra' ? 'extra' : 'primary' });
    }
    if (bind_mode !== 'extra' && !(await exists(path.join(ws, 'worldbooks', '_embedded', 'book.json')))) {
        manifest.mirrorPrimaryToEmbedded = true;
    }
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    // Bind primary worldbook inside card/meta.json extensions.world automatically
    if (bind_mode !== 'extra') {
        const metaPath = path.join(ws, 'card', 'meta.json');
        const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
        meta.extensions ??= {};
        meta.extensions.world = safeName;
        await fs.writeFile(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
    }

    return { repo_id, worldbook: safeName, bind_mode, dir: `worldbooks/${dirSlug}` };
}

export async function listWorkspaceFiles(dirs, config, { repo_id } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    const files = (await walkWorkspaceFiles(ws, ws)).sort();
    return { repo_id, files };
}

export async function readWorkspaceFile(dirs, config, { repo_id, rel_path, start_line = 1, end_line = 400 } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    const { resolved, rel } = assertInsideWorkspace(ws, rel_path);
    const raw = await fs.readFile(resolved, 'utf8');
    const lines = raw.split(/\r?\n/);
    const start = Math.max(1, Number(start_line) || 1);
    const end = Math.min(lines.length, Number(end_line) || Math.min(lines.length, start + 399));
    const content = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`).join('\n');
    return { repo_id, rel_path: rel, total_lines: lines.length, showing: `${start}-${end}`, content };
}

export async function searchWorkspace(dirs, config, { repo_id, query, max_matches = 30 } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    const q = String(query ?? '').toLowerCase();
    if (!q) throw new Error('query 不能为空。');
    const limit = Math.min(80, Math.max(1, Number(max_matches) || 30));
    const files = await walkWorkspaceFiles(ws, ws);
    const matches = [];
    for (const rel of files) {
        if (matches.length >= limit) break;
        const text = await fs.readFile(path.join(ws, rel), 'utf8').catch(() => '');
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && matches.length < limit; i++) {
            if (lines[i].toLowerCase().includes(q)) {
                matches.push({ rel_path: rel, line: i + 1, text: lines[i].slice(0, 220) });
            }
        }
    }
    return { repo_id, query, match_count: matches.length, matches };
}

export async function patchWorkspaceFile(dirs, config, { repo_id, rel_path, target, replacement } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    const { resolved, rel } = assertInsideWorkspace(ws, rel_path);
    const orig = await fs.readFile(resolved, 'utf8');
    const t = String(target ?? '');
    if (!t) throw new Error('target 不能为空。');
    const idx = orig.indexOf(t);
    if (idx === -1) {
        throw new Error(`未在 ${rel} 中找到精确匹配的 target，请先 read_file 核对原文。`);
    }
    if (orig.indexOf(t, idx + t.length) !== -1) {
        throw new Error(`target 在 ${rel} 中出现多次，请提供更多上下文确保唯一匹配。`);
    }
    const next = orig.slice(0, idx) + String(replacement ?? '') + orig.slice(idx + t.length);
    await fs.writeFile(resolved, next, 'utf8');
    return { status: 'patched', repo_id, rel_path: rel, bytes_before: orig.length, bytes_after: next.length };
}

export async function writeWorkspaceFile(dirs, config, { repo_id, rel_path, content } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    const { resolved, rel } = assertInsideWorkspace(ws, rel_path);
    await ensureDir(path.dirname(resolved));
    const body = String(content ?? '');
    await fs.writeFile(resolved, body, 'utf8');
    return { status: 'written', repo_id, rel_path: rel, bytes: body.length };
}

export async function deleteWorkspaceFile(dirs, config, { repo_id, rel_path } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    const { resolved, rel } = assertInsideWorkspace(ws, rel_path);
    // Protect core card/meta.json from accidental deletion
    if (rel === 'card/meta.json') {
        throw new Error('不允许删除 card/meta.json。');
    }
    await fs.unlink(resolved);
    return { status: 'deleted', repo_id, rel_path: rel };
}

function parseRegexPattern(pattern) {
    // SillyTavern regex scripts may use /pattern/flags or plain regex string
    const slashMatch = /^\/([\s\S]*)\/([dgimsuvy]*)$/.exec(pattern);
    if (slashMatch) {
        return new RegExp(slashMatch[1], slashMatch[2]);
    }
    return new RegExp(pattern);
}

function collectTavernHelperScripts(node, out = []) {
    if (!node) return out;
    if (Array.isArray(node)) {
        for (const item of node) collectTavernHelperScripts(item, out);
        return out;
    }
    if (typeof node === 'object') {
        if (typeof node.content === 'string' && (node.type === 'script' || node.id || node.name)) {
            out.push({ name: node.name || node.id || 'unnamed_script', content: node.content });
        }
        if (Array.isArray(node.scripts)) collectTavernHelperScripts(node.scripts, out);
    }
    return out;
}

/**
 * Three-stage pre-pack validation:
 * 1) Card metadata & required fields
 * 2) All worldbook book.json + entry ---json frontmatter
 * 3) regex_scripts RegExp compilation + tavern_helper JSON & JS syntax check
 */
export async function validateWorkspace(dirs, config, { repo_id } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    const errors = [];
    const warnings = [];

    const manifestPath = path.join(ws, '.rp-studio.json');
    if (!(await exists(manifestPath))) {
        return { valid: false, errors: ['缺少 .rp-studio.json 工作区元数据。'], warnings };
    }
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));

    // Stage 1: card/meta.json & name
    let meta = null;
    try {
        meta = JSON.parse(await fs.readFile(path.join(ws, 'card', 'meta.json'), 'utf8'));
        if (!String(meta?.data?.name ?? '').trim()) {
            errors.push('card/meta.json 中的 data.name 不能为空。');
        }
    } catch (e) {
        errors.push(`card/meta.json 解析失败: ${e.message}`);
    }

    // Stage 2: Worldbooks
    const wbRoot = path.join(ws, 'worldbooks');
    if (await exists(wbRoot)) {
        const dirsList = await fs.readdir(wbRoot, { withFileTypes: true });
        for (const d of dirsList) {
            if (!d.isDirectory()) continue;
            const bookDir = path.join(wbRoot, d.name);
            if (!(await exists(path.join(bookDir, 'book.json')))) continue;
            try {
                const book = await readWorldbookDir(bookDir);
                const isEmbedded = d.name === '_embedded';
                const entriesList = isEmbedded ? (book.entries ?? []) : Object.values(book.entries ?? {});
                const keyField = isEmbedded ? 'keys' : 'key';
                entriesList.forEach((entry, idx) => {
                    if (!Array.isArray(entry[keyField]) && !entry.constant) {
                        warnings.push(`世界书 ${d.name} 第 ${idx + 1} 条（${entry.comment || entry.name || idx}）缺少 ${keyField} 数组。`);
                    }
                    if (typeof entry.content !== 'string') {
                        errors.push(`世界书 ${d.name} 第 ${idx + 1} 条的 content 必须是文本。`);
                    }
                });
            } catch (e) {
                errors.push(`世界书 ${d.name} 校验失败: ${e.message}`);
            }
        }
    }

    // Stage 3a: regex_scripts.json
    const regexPath = path.join(ws, 'scripts', 'regex_scripts.json');
    if (await exists(regexPath)) {
        try {
            const rules = JSON.parse(await fs.readFile(regexPath, 'utf8'));
            if (!Array.isArray(rules)) {
                errors.push('scripts/regex_scripts.json 必须是数组。');
            } else {
                rules.forEach((rule, idx) => {
                    if (!rule || typeof rule !== 'object' || typeof rule.findRegex !== 'string' || typeof rule.replaceString !== 'string') {
                        errors.push(`正则第 ${idx + 1} 项缺少 findRegex 或 replaceString 文本字段。`);
                        return;
                    }
                    if (rule.findRegex.trim()) {
                        try {
                            parseRegexPattern(rule.findRegex);
                        } catch (reErr) {
                            errors.push(`正则第 ${idx + 1} 项（${rule.scriptName || idx}）语法错误: ${reErr.message}`);
                        }
                    }
                });
            }
        } catch (e) {
            errors.push(`scripts/regex_scripts.json JSON 语法错误: ${e.message}`);
        }
    }

    // Stage 3b: tavern_helper.json (JSON + JS syntax check via vm.Script without executing!)
    const thPath = path.join(ws, 'scripts', 'tavern_helper.json');
    if (await exists(thPath)) {
        try {
            const th = JSON.parse(await fs.readFile(thPath, 'utf8'));
            const scripts = collectTavernHelperScripts(th);
            for (const s of scripts) {
                if (!s.content.trim()) continue;
                try {
                    new vm.Script(s.content, { filename: s.name });
                } catch (jsErr) {
                    // Some tavern_helper scripts use ESM import/export; warn rather than hard-fail if it's purely ESM token
                    if (/Cannot use import statement|Unexpected token 'export'/.test(jsErr.message)) {
                        warnings.push(`酒馆助手脚本 ${s.name} 使用了 ESM 语法（跳过 CJS 校验）。`);
                    } else {
                        errors.push(`酒馆助手脚本 ${s.name} JS 语法错误: ${jsErr.message}`);
                    }
                }
            }
        } catch (e) {
            errors.push(`scripts/tavern_helper.json JSON 语法错误: ${e.message}`);
        }
    }

    return { valid: errors.length === 0, errors, warnings, manifest };
}

export async function gitDiff(dirs, config, { repo_id } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    ensureOwnGitInitialized(ws);
    const status = runGit(ws, ['status', '--short']);
    const diff = runGit(ws, ['diff']);
    const untracked = runGit(ws, ['ls-files', '--others', '--exclude-standard'])
        .split(/\r?\n/)
        .filter(Boolean);
    return {
        repo_id,
        status: status || '(clean)',
        untracked,
        diff: diff.slice(0, 60000),
        truncated: diff.length > 60000,
    };
}

export async function gitLog(dirs, config, { repo_id, limit = 20 } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    ensureOwnGitInitialized(ws);
    const n = Math.min(50, Math.max(1, Number(limit) || 20));
    const raw = runGit(ws, ['log', `-n`, String(n), '--pretty=format:%h\t%ci\t%s']);
    const commits = raw
        ? raw.split(/\r?\n/).map(line => {
            const [hash, date, ...msgParts] = line.split('\t');
            return { hash, date, message: msgParts.join('\t') };
        })
        : [];
    return { repo_id, commits };
}

export async function gitCommit(dirs, config, { repo_id, message = 'chore: save card edits' } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    ensureOwnGitInitialized(ws);
    runGit(ws, ['add', '-A']);
    const status = runGit(ws, ['status', '--porcelain']);
    if (!status) return { repo_id, committed: false, message: '当前没有改动需要提交。' };
    try {
        runGit(ws, ['commit', '-m', String(message).trim() || 'chore: save card edits']);
    } catch {
        runGit(ws, ['config', 'user.name', 'rp-studio']);
        runGit(ws, ['config', 'user.email', 'rp-studio@local']);
        runGit(ws, ['commit', '-m', String(message).trim() || 'chore: save card edits']);
    }
    const head = runGit(ws, ['rev-parse', '--short', 'HEAD']);
    return { repo_id, committed: true, commit: head };
}

export async function gitRollback(dirs, config, { repo_id, commit = 'HEAD' } = {}) {
    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    ensureOwnGitInitialized(ws);
    const safeRef = String(commit ?? 'HEAD').trim();
    if (!/^[a-zA-Z0-9._~^/-]+$/.test(safeRef)) {
        throw new Error(`非法 Git 引用: ${commit}`);
    }
    if (safeRef === 'HEAD') {
        // Discard all uncommitted modifications and remove untracked files (preserving .backups & .rp-studio.json)
        runGit(ws, ['checkout', '--', '.']);
        runGit(ws, ['clean', '-fd', '-e', '.backups/', '-e', '.rp-studio.json']);
        return { repo_id, rolled_back_to: 'HEAD (discarded uncommitted changes)' };
    }
    // Checkout historical snapshot into working tree (non-destructive: creates new uncommitted state user can inspect & commit/pack!)
    runGit(ws, ['checkout', safeRef, '--', 'card', 'worldbooks', 'scripts', 'taste']);
    return { repo_id, rolled_back_to: safeRef, note: '已恢复该历史版本到工作区，可在 Diff 核对后点击写回酒馆。' };
}

/**
 * Validate, backup, and pack workspace back into SillyTavern character PNG & linked worldbooks.
 */
export async function packCard(dirs, config, { repo_id, commit_message = '' } = {}) {
    const validation = await validateWorkspace(dirs, config, { repo_id });
    if (!validation.valid) {
        const err = new Error(`写回前校验未通过：\n- ${validation.errors.join('\n- ')}`);
        err.validation = validation;
        throw err;
    }

    const ws = resolveWorkspaceDir(dirs, config, repo_id);
    const manifestPath = path.join(ws, '.rp-studio.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));

    // Reassemble card JSON
    const meta = JSON.parse(await fs.readFile(path.join(ws, 'card', 'meta.json'), 'utf8'));
    const data = structuredClone(meta.data ?? {});
    const extensions = structuredClone(meta.extensions ?? {});

    for (const [field, filename] of PROSE_FIELDS) {
        const fp = path.join(ws, 'card', filename);
        if (await exists(fp)) data[field] = await fs.readFile(fp, 'utf8');
    }

    const altDir = path.join(ws, 'card', 'alternate_greetings');
    const altFiles = (await exists(altDir))
        ? (await fs.readdir(altDir)).filter(f => f.endsWith('.md')).sort()
        : [];
    data.alternate_greetings = [];
    for (const f of altFiles) {
        data.alternate_greetings.push(await fs.readFile(path.join(altDir, f), 'utf8'));
    }

    const regexPath = path.join(ws, 'scripts', 'regex_scripts.json');
    if (await exists(regexPath)) {
        extensions.regex_scripts = JSON.parse(await fs.readFile(regexPath, 'utf8'));
    }
    const thPath = path.join(ws, 'scripts', 'tavern_helper.json');
    if (await exists(thPath)) {
        extensions.tavern_helper = JSON.parse(await fs.readFile(thPath, 'utf8'));
    }
    data.extensions = extensions;

    // Reassemble linked worldbooks first so primary worldbook can be auto-mirrored into PNG character_book
    const worldsToWrite = [];
    for (const w of manifest.syncedWorlds ?? []) {
        const wDir = path.join(ws, 'worldbooks', w.dir);
        if (await exists(path.join(wDir, 'book.json'))) {
            const bookData = await readWorldbookDir(wDir);
            worldsToWrite.push({
                ...w,
                targetFile: path.join(dirs.worlds, `${sanitizeSingleSegment(w.name, '世界书名称')}.json`),
                data: bookData,
            });
        }
    }

    let mirroredEmbedded = null;
    const embeddedDir = path.join(ws, 'worldbooks', '_embedded');
    if (await exists(path.join(embeddedDir, 'book.json'))) {
        data.character_book = await readWorldbookDir(embeddedDir);
    } else if (manifest.mirrorPrimaryToEmbedded) {
        const primaryWorld =
            worldsToWrite.find(w => w.bind === 'primary') ??
            worldsToWrite.find(w => w.name === extensions.world);
        if (primaryWorld) {
            data.character_book = convertWorldInfoToCharacterBook(primaryWorld.name, primaryWorld.data);
            mirroredEmbedded = primaryWorld.name;
        }
    }

    const cardObj = {
        ...(meta.top_extra ?? {}),
        spec: meta.spec ?? 'chara_card_v2',
        spec_version: meta.spec_version ?? '2.0',
        data,
    };
    for (const key of TOP_MIRROR_FIELDS) {
        if (Object.hasOwn(data, key)) cardObj[key] = data[key];
    }

    const targetPngPath = path.join(dirs.characters, sanitizeSingleSegment(manifest.avatarFilename, '角色卡文件名'));
    await ensureDir(dirs.characters);
    await ensureDir(dirs.worlds);

    // Timestamped backup of existing live files before overwriting
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(ws, '.backups', stamp);
    await ensureDir(backupDir);

    let basePngBuffer;
    if (await exists(targetPngPath)) {
        await fs.copyFile(targetPngPath, path.join(backupDir, manifest.avatarFilename));
        basePngBuffer = await fs.readFile(targetPngPath);
    } else {
        basePngBuffer = createPlaceholderPng(128, 128);
    }

    for (const w of worldsToWrite) {
        if (await exists(w.targetFile)) {
            await fs.copyFile(w.targetFile, path.join(backupDir, `${w.dir}.json`));
        }
    }

    // Atomic write PNG
    const updatedPng = writeCardToPng(basePngBuffer, cardObj);
    const tmpPng = `${targetPngPath}.rpstudio.tmp`;
    await fs.writeFile(tmpPng, updatedPng);
    await fs.rename(tmpPng, targetPngPath);

    // Atomic write linked worldbooks
    for (const w of worldsToWrite) {
        const tmpW = `${w.targetFile}.rpstudio.tmp`;
        await fs.writeFile(tmpW, JSON.stringify(w.data, null, 2) + '\n', 'utf8');
        await fs.rename(tmpW, w.targetFile);
    }

    // Update manifest (no longer isNew after first pack)
    manifest.isNew = false;
    manifest.cardName = data.name;
    manifest.lastPackedAt = new Date().toISOString();
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    // Optional Git commit
    let commitRes = null;
    if (commit_message) {
        commitRes = await gitCommit(dirs, config, { repo_id, message: commit_message });
    }

    return {
        packed: true,
        repo_id,
        avatar: manifest.avatarFilename,
        card_name: data.name,
        worlds_written: worldsToWrite.map(w => ({ name: w.name, bind: w.bind })),
        mirrored_embedded: mirroredEmbedded,
        backup_dir: backupDir,
        warnings: validation.warnings,
        commit: commitRes?.commit ?? null,
    };
}
