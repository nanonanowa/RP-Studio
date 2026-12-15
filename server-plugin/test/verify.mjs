import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPlaceholderPng, readCardFromPng, writeCardToPng } from '../lib/png-card.js';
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
    packCard,
    patchWorkspaceFile,
    readWorkspaceFile,
    searchWorkspace,
    unpackCard,
    validateWorkspace,
    writeWorkspaceFile,
} from '../lib/repo-manager.js';
import { inspectChatIndex, listChats, readChatFloors, recallArchivedFloors, searchChat } from '../lib/chat-reader.js';
import {
    browseRefDir,
    findRefFiles,
    grepRefs,
    listRefRoots,
    outlineRefFile,
    readRefSlice,
} from '../lib/ref-library.js';
import { executeAgentTool, info, init } from '../index.js';
import {
    appendUsageRecord,
    backfillUsageFromChats,
    exportUsageCsv,
    queryUsageSummary,
} from '../lib/usage-ledger.js';

async function main() {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rp-studio-test-'));
    try {
        const dirs = {
            root: path.join(tmpRoot, 'user-data'),
            characters: path.join(tmpRoot, 'user-data', 'characters'),
            worlds: path.join(tmpRoot, 'user-data', 'worlds'),
            chats: path.join(tmpRoot, 'user-data', 'chats'),
        };
        await fs.mkdir(dirs.characters, { recursive: true });
        await fs.mkdir(dirs.worlds, { recursive: true });
        await fs.mkdir(dirs.chats, { recursive: true });

        // Regression setup: simulate SillyTavern itself being a parent git repo with user-data ignored!
        execFileSync('git', ['init'], { cwd: tmpRoot, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'parent'], { cwd: tmpRoot, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'parent@local'], { cwd: tmpRoot, stdio: 'ignore' });
        await fs.writeFile(path.join(tmpRoot, '.gitignore'), 'user-data/\n', 'utf8');
        execFileSync('git', ['add', '.gitignore'], { cwd: tmpRoot, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'PARENT_ST_REPO_COMMIT'], { cwd: tmpRoot, stdio: 'ignore' });

        // 1. Test PNG V2/V3 roundtrip + synthetic card + primary & extra worldbooks + regex + tavern_helper
        const sampleCard = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: '测试角色',
                description: '初始角色描述。',
                personality: '沉稳',
                scenario: '书房对话',
                first_mes: '你好，欢迎来到书房。',
                mes_example: '<START>\n{{user}}: 你好\n{{char}}: 坐吧。',
                alternate_greetings: ['备用开场白一'],
                tags: ['test'],
                character_book: {
                    name: '卡内书',
                    entries: [{ id: 0, keys: ['怀表'], comment: '古董怀表', content: '一只停在三点钟的铜怀表。', enabled: true }],
                    extensions: {},
                },
                extensions: {
                    world: '主世界书',
                    regex_scripts: [{ scriptName: '测试正则', findRegex: '/foo/g', replaceString: 'bar' }],
                    tavern_helper: { scripts: [{ id: 's1', name: 'helper.js', type: 'script', content: 'const x = 1 + 2;' }], variables: { mood: 10 } },
                },
            },
        };
        const pngBuf = writeCardToPng(createPlaceholderPng(32, 32), sampleCard);
        await fs.writeFile(path.join(dirs.characters, 'test_char.png'), pngBuf);
        await fs.writeFile(path.join(dirs.worlds, '主世界书.json'), JSON.stringify({
            entries: { '0': { uid: 0, key: ['书房'], comment: '书房设定', content: '落地窗外在下雨。', constant: false, order: 100 } },
        }, null, 2));
        await fs.writeFile(path.join(dirs.worlds, '附加世界书.json'), JSON.stringify({
            entries: { '0': { uid: 0, key: ['茶'], comment: '红茶', content: '伯爵红茶。', constant: false, order: 90 } },
        }, null, 2));

        const config = { reposDir: '', referenceRoots: [] };

        // List & unpack with extra_worlds
        const listed = await listCards(dirs);
        assert.deepEqual(listed.cards, ['test_char.png']);

        const unpacked = await unpackCard(dirs, config, { avatar: 'test_char.png', extra_worlds: ['附加世界书'] });
        assert.equal(unpacked.repo_id, 'test_char');
        assert.equal(unpacked.manifest.syncedWorlds.length, 2);

        // Regression test: SillyTavern passes relative dirs.root (e.g. "data/default-user")
        const relDirs = Object.fromEntries(
            Object.entries(dirs).map(([k, v]) => [k, path.relative(process.cwd(), v)]),
        );
        const relUnpacked = await unpackCard(relDirs, config, { avatar: 'test_char.png', repo_id: '相对路径测试：冒号' });
        assert.equal(relUnpacked.repo_id, '相对路径测试：冒号');

        const filesRes = await listWorkspaceFiles(dirs, config, { repo_id: 'test_char' });
        assert.ok(filesRes.files.includes('card/description.md'));
        assert.ok(filesRes.files.includes('worldbooks/_embedded/entries/000_古董怀表.md'));
        assert.ok(filesRes.files.includes('worldbooks/主世界书/entries/000_书房设定.md'));
        assert.ok(filesRes.files.includes('worldbooks/附加世界书/entries/000_红茶.md'));

        // Patch, search, read, diff, validate, pack
        await patchWorkspaceFile(dirs, config, {
            repo_id: 'test_char',
            rel_path: 'card/description.md',
            target: '初始角色描述。',
            replacement: '修订后的角色描述：更加立体。',
        });
        await writeWorkspaceFile(dirs, config, {
            repo_id: 'test_char',
            rel_path: 'worldbooks/主世界书/entries/001_新条目.md',
            content: '---json\n{"uid": 1, "key": ["雨伞"], "comment": "黑伞", "order": 100}\n---\n门口靠着一把黑伞。\n',
        });

        const searchRes = await searchWorkspace(dirs, config, { repo_id: 'test_char', query: '黑伞' });
        assert.equal(searchRes.match_count, 2);

        const diffBeforePack = await gitDiff(dirs, config, { repo_id: 'test_char' });
        assert.ok(diffBeforePack.diff.includes('修订后的角色描述'));
        assert.ok(diffBeforePack.untracked.some(f => f.includes('001_新条目.md')));

        // Negative validation test: bad regex & bad JS syntax should be rejected!
        await writeWorkspaceFile(dirs, config, {
            repo_id: 'test_char',
            rel_path: 'scripts/regex_scripts.json',
            content: JSON.stringify([{ scriptName: '坏正则', findRegex: '/[unclosed/', replaceString: '' }]),
        });
        const badVal = await validateWorkspace(dirs, config, { repo_id: 'test_char' });
        assert.equal(badVal.valid, false);
        assert.ok(badVal.errors.some(e => e.includes('语法错误')));

        // Restore good regex and test delete_file + pack + backup + commit + rollback
        await writeWorkspaceFile(dirs, config, {
            repo_id: 'test_char',
            rel_path: 'scripts/regex_scripts.json',
            content: JSON.stringify([{ scriptName: '测试正则', findRegex: '/foo/g', replaceString: 'bar' }]),
        });
        await deleteWorkspaceFile(dirs, config, {
            repo_id: 'test_char',
            rel_path: 'worldbooks/主世界书/entries/001_新条目.md',
        });

        const packRes = await packCard(dirs, config, { repo_id: 'test_char', commit_message: 'test: revise description' });
        assert.equal(packRes.packed, true);
        assert.ok(packRes.commit);

        const reparsedPng = readCardFromPng(await fs.readFile(path.join(dirs.characters, 'test_char.png')));
        assert.equal(reparsedPng.data.description, '修订后的角色描述：更加立体。');
        assert.equal(reparsedPng.spec, 'chara_card_v3'); // ccv3 written & read cleanly

        // Test git log & rollback (MUST contain ONLY card commits, NEVER PARENT_ST_REPO_COMMIT!)
        const logRes = await gitLog(dirs, config, { repo_id: 'test_char' });
        assert.ok(logRes.commits.length >= 2);
        assert.ok(logRes.commits.every(c => !c.message.includes('PARENT_ST_REPO_COMMIT')));
        const initialHash = logRes.commits.at(-1).hash;
        await gitRollback(dirs, config, { repo_id: 'test_char', commit: initialHash });
        const revertedDesc = await readWorkspaceFile(dirs, config, { repo_id: 'test_char', rel_path: 'card/description.md' });
        assert.ok(revertedDesc.content.includes('初始角色描述。'));

        // 2. Test brand-new card workspace + new linked worldbook + pack creates fresh PNG!
        const created = await createCardWorkspace(dirs, config, { name: '全新角色', description: '从零创建', first_mes: '初次见面。' });
        await createWorldbook(dirs, config, { repo_id: created.repo_id, name: '新世界书', bind_mode: 'primary' });
        const newPack = await packCard(dirs, config, { repo_id: created.repo_id, commit_message: 'feat: initial pack' });
        const newCardParsed = readCardFromPng(await fs.readFile(path.join(dirs.characters, newPack.avatar)));
        assert.equal(newCardParsed.data.name, '全新角色');
        assert.equal(newCardParsed.data.extensions.world, '新世界书');
        assert.equal(newPack.mirrored_embedded, '新世界书');
        assert.equal(newCardParsed.data.character_book?.name, '新世界书');
        assert.ok((await listRepos(dirs, config)).repos.length === 3);

        // 2b. Test single-source-of-truth worldbook deduplication + pack auto-mirror into PNG character_book
        const dupCard = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: '同源测试角色',
                description: '测试去重与自动镜像。',
                personality: '',
                scenario: '',
                first_mes: '你好。',
                mes_example: '',
                alternate_greetings: [],
                tags: [],
                character_book: {
                    name: '同源世界书',
                    entries: [
                        { id: 0, keys: ['工坊'], comment: '工坊规矩', content: '工坊午夜关门。', enabled: true, constant: true, insertion_order: 100, position: 'before_char' },
                        { id: 1, keys: ['钥匙'], comment: '旧版钥匙', content: '铜钥匙放在抽屉里。', enabled: true, constant: false, insertion_order: 90, position: 'after_char' },
                    ],
                    extensions: {},
                },
                extensions: { world: '同源世界书' },
            },
        };
        await fs.writeFile(path.join(dirs.characters, 'dup_char.png'), writeCardToPng(createPlaceholderPng(32, 32), dupCard));
        // Simulate ST worlds/*.json having one entry already updated in ST (same name, 1 exact match + 1 edited match)
        await fs.writeFile(path.join(dirs.worlds, '同源世界书.json'), JSON.stringify({
            entries: {
                '0': { uid: 0, key: ['工坊'], comment: '工坊规矩', content: '工坊午夜关门。', constant: true, order: 100, position: 0, disable: false },
                '1': { uid: 1, key: ['钥匙', '银钥匙'], comment: '旧版钥匙', content: '银钥匙改放到壁炉暗格里。', constant: false, order: 90, position: 1, disable: false },
            },
        }, null, 2));

        // Pre-seed a stale legacy worldbooks/_embedded directory to verify unpack cleans it up
        const legacyEmbDir = path.join(dirs.root, 'rp-studio-repos', 'dup_char', 'worldbooks', '_embedded');
        await fs.mkdir(legacyEmbDir, { recursive: true });
        await fs.writeFile(path.join(legacyEmbDir, 'book.json'), '{"name":"同源世界书","_embedded":true}\n', 'utf8');

        const dupUnpacked = await unpackCard(dirs, config, { avatar: 'dup_char.png' });
        assert.equal(dupUnpacked.manifest.mirrorPrimaryToEmbedded, true);
        const dupFiles = await listWorkspaceFiles(dirs, config, { repo_id: 'dup_char' });
        assert.ok(dupFiles.files.every(f => !f.startsWith('worldbooks/_embedded/')));
        assert.ok(dupFiles.files.includes('worldbooks/同源世界书/entries/000_工坊规矩.md'));
        assert.ok(dupFiles.files.includes('worldbooks/同源世界书/entries/001_旧版钥匙.md'));

        // Edit ONLY the single primary worldbook + add a new entry, then pack
        await patchWorkspaceFile(dirs, config, {
            repo_id: 'dup_char',
            rel_path: 'worldbooks/同源世界书/entries/000_工坊规矩.md',
            target: '工坊午夜关门。',
            replacement: '工坊凌晨两点关门。',
        });
        await writeWorkspaceFile(dirs, config, {
            repo_id: 'dup_char',
            rel_path: 'worldbooks/同源世界书/entries/002_新词条.md',
            content: '---json\n{"uid": 2, "key": ["阁楼"], "comment": "阁楼密室", "constant": false, "order": 80, "position": 1, "disable": false}\n---\n阁楼里藏着旧图纸。\n',
        });
        const dupPack = await packCard(dirs, config, { repo_id: 'dup_char', commit_message: 'feat: edit single primary worldbook' });
        assert.equal(dupPack.mirrored_embedded, '同源世界书');

        // Verify BOTH worlds/同源世界书.json AND PNG data.character_book were updated in lockstep!
        const writtenPrimaryJson = JSON.parse(await fs.readFile(path.join(dirs.worlds, '同源世界书.json'), 'utf8'));
        assert.equal(Object.keys(writtenPrimaryJson.entries).length, 3);
        assert.equal(writtenPrimaryJson.entries['0'].content.trim(), '工坊凌晨两点关门。');

        const reparsedDupPng = readCardFromPng(await fs.readFile(path.join(dirs.characters, 'dup_char.png')));
        assert.equal(reparsedDupPng.data.character_book?.name, '同源世界书');
        assert.equal(reparsedDupPng.data.character_book?.entries.length, 3);
        const mirrored0 = reparsedDupPng.data.character_book.entries.find(e => e.id === 0);
        const mirrored2 = reparsedDupPng.data.character_book.entries.find(e => e.id === 2);
        assert.equal(mirrored0.content.trim(), '工坊凌晨两点关门。');
        assert.equal(mirrored0.position, 'before_char');
        assert.equal(mirrored0.constant, true);
        assert.equal(mirrored2.comment, '阁楼密室');
        assert.deepEqual(mirrored2.keys, ['阁楼']);
        assert.equal(mirrored2.position, 'after_char');
        assert.equal(mirrored2.enabled, true);

        // 3. Test chat reader (multi-swipe + starred + folded OOC + search across swipes)
        const chatDir = path.join(dirs.chats, 'test_char');
        await fs.mkdir(chatDir, { recursive: true });
        const chatLines = [
            JSON.stringify({ user_name: 'User', character_name: '测试角色', chat_metadata: {} }),
            JSON.stringify({ is_user: false, name: '测试角色', mes: '开场白。', swipe_id: 0, swipes: ['开场白。'] }),
            JSON.stringify({ is_user: true, name: 'User', mes: '推门进来。' }),
            JSON.stringify({
                is_user: false,
                name: '测试角色',
                mes: '这是定稿：她只是微微颔首，没有立刻开口。',
                swipe_id: 1,
                swipes: ['这是初稿：她立刻冲上来热情解释了一大堆话。', '这是定稿：她只是微微颔首，没有立刻开口。'],
                extra: { rp_star: true, rp_star_note: '这里改完的留白感很对味' },
            }),
            JSON.stringify({ is_user: true, name: 'User', mes: '(ooc: 上一段太直白了，留白感不够)', extra: { rp_folded: true } }),
        ];
        await fs.writeFile(path.join(chatDir, 'session1.jsonl'), chatLines.join('\n') + '\n', 'utf8');

        const chatsRes = await listChats(dirs, { avatar: 'test_char.png' });
        assert.equal(chatsRes.chats[0].floors, 4);

        const idxRes = await inspectChatIndex(dirs, { avatar: 'test_char.png', chat_file: 'session1.jsonl' });
        assert.equal(idxRes.starred_floors.length, 1);
        assert.equal(idxRes.multi_swipe_floors.length, 1);
        assert.ok(idxRes.suspected_ooc_floors.length >= 1);

        const chatSearch = await searchChat(dirs, { avatar: 'test_char.png', chat_file: 'session1.jsonl', query: '热情解释', search_swipes: true });
        assert.equal(chatSearch.match_count, 1);
        assert.equal(chatSearch.matches[0].swipe_index, 0);

        const floors = await readChatFloors(dirs, { avatar: 'test_char.png', chat_file: 'session1.jsonl', start: 2, end: 3, include_swipes: true });
        assert.equal(floors.floors[0].all_swipes.length, 2);

        // 3b. Test Hybrid Archived Floor Recall (coordinate lookup, multi-query BM25/IDF + CJK 2-gram, ±1 Q&A window, max_floor bound, chatId without .jsonl)
        const recallChatLines = [
            JSON.stringify({ user_name: 'User', character_name: '测试角色', chat_metadata: {} }),
            JSON.stringify({ is_user: false, name: '测试角色', mes: '欢迎来到雾港旧宅。' }), // #0
            JSON.stringify({ is_user: true, name: 'User', mes: '我在壁炉旁发现了什么？' }), // #1
            JSON.stringify({ is_user: false, name: '测试角色', mes: '你拾起一只刻着紫藤花纹的银质怀表，表盖内侧写着暗号“三点钟重逢”。', extra: { rp_star: true, rp_star_note: '关键道具怀表' } }), // #2
            JSON.stringify({ is_user: true, name: 'User', mes: '（OOC：约定这个怀表的回溯能力留到第三幕再解锁）' }), // #3
            JSON.stringify({ is_user: false, name: '测试角色', mes: '没问题，已记下该延后方案，接下来进入晚宴场景。' }), // #4
            JSON.stringify({ is_user: true, name: 'User', mes: '晚宴上管家端来了红酒。' }), // #5 (unarchived hot floor)
            JSON.stringify({ is_user: false, name: '测试角色', mes: '酒杯里映出壁灯摇曳的火光与夜莺胸针。' }), // #6 (unarchived hot floor)
        ];
        await fs.writeFile(path.join(chatDir, 'recall_session.jsonl'), recallChatLines.join('\n') + '\n', 'utf8');

        // Pass chat_file WITHOUT .jsonl suffix (same as ST's context.chatId) + max_floor=4
        const coordRecall = await recallArchivedFloors(dirs, {
            avatar: 'test_char.png',
            chat_file: 'recall_session',
            max_floor: 4,
            floors: [[1, 2]],
            queries: [],
        });
        assert.equal(coordRecall.blocks.length, 1);
        assert.equal(coordRecall.blocks[0].range, '#1-#2');
        assert.ok(coordRecall.blocks[0].floors.some(f => f.floor === 2 && f.text.includes('紫藤花纹')));

        const kwRecall = await recallArchivedFloors(dirs, {
            avatar: 'test_char.png',
            chat_file: 'recall_session',
            max_floor: 4,
            queries: ['银质怀表', '三点钟重逢'],
        });
        assert.ok(kwRecall.blocks.length >= 1);
        // Should center on #2 and automatically expand ±1 to include #1 user question and #3 follow-up!
        const kwFloors = kwRecall.blocks.flatMap(b => b.floors.map(f => f.floor));
        assert.ok(kwFloors.includes(1) && kwFloors.includes(2) && kwFloors.includes(3));

        // Verify max_floor boundary strictly excludes unarchived hot floors (#5, #6)
        const boundedRecall = await recallArchivedFloors(dirs, {
            avatar: 'test_char.png',
            chat_file: 'recall_session',
            max_floor: 4,
            queries: ['夜莺胸针'],
        });
        assert.equal(boundedRecall.blocks.length, 0);

        // Verify executeAgentTool exposes recall_chat_floors
        const toolRecall = await executeAgentTool(dirs, config, 'recall_chat_floors', {
            avatar: 'test_char.png',
            chat_file: 'recall_session',
            max_floor: 4,
            queries: ['第三幕', '回溯能力'],
        });
        assert.ok(toolRecall.blocks.some(b => b.floors.some(f => f.floor === 3)));

        // 4. Test configurable Reference Library (empty default, nested browse, find, grep, outline, read, sandbox security)
        assert.equal((await listRefRoots(config)).roots.length, 0);

        const refRootDir = path.join(tmpRoot, 'my-refs');
        const outsideFile = path.join(tmpRoot, 'secret-outside.txt');
        await fs.mkdir(path.join(refRootDir, '系列A', '第一卷'), { recursive: true });
        await fs.writeFile(outsideFile, 'SHOULD_NEVER_READ', 'utf8');
        await fs.writeFile(
            path.join(refRootDir, '系列A', '第一卷', '合集.txt'),
            '序章 雨夜\n窗外下着细雨。\n第1章 钟楼\n铜钟敲响了三下，街道归于寂静。\n第2章 雾港\n雾气漫过石阶。\n',
            'utf8',
        );
        // Create symlink pointing outside sandbox to verify escape block
        await fs.symlink(outsideFile, path.join(refRootDir, 'escape-link.txt'));

        const refConfig = { reposDir: '', referenceRoots: [{ id: 'demo_refs', path: refRootDir, enabled: true }] };
        const rootsList = await listRefRoots(refConfig);
        assert.equal(rootsList.roots[0].readable, true);

        const topBrowse = await browseRefDir(refConfig, { root_id: 'demo_refs' });
        assert.equal(topBrowse.dirs[0].name, '系列A');

        const foundFiles = await findRefFiles(refConfig, { query: '合集' });
        assert.equal(foundFiles.count, 1);

        const grepRes = await grepRefs(refConfig, { query: '铜钟', root_id: 'demo_refs', subpath: '系列A' });
        assert.equal(grepRes.match_count, 1);
        assert.equal(grepRes.matches[0].line, 4);

        const outlineRes = await outlineRefFile(refConfig, { root_id: 'demo_refs', rel_path: '系列A/第一卷/合集.txt' });
        assert.equal(outlineRes.heading_count, 3);

        const sliceRes = await readRefSlice(refConfig, { root_id: 'demo_refs', rel_path: '系列A/第一卷/合集.txt', start_line: 3, end_line: 4 });
        assert.ok(sliceRes.content.includes('铜钟敲响了三下'));

        // Security assertions: path traversal & symlink escape MUST fail!
        await assert.rejects(() => readRefSlice(refConfig, { root_id: 'demo_refs', rel_path: '../secret-outside.txt' }), /越界/);
        await assert.rejects(() => readRefSlice(refConfig, { root_id: 'demo_refs', rel_path: 'escape-link.txt' }), /越界/);

        // 5. Test executeAgentTool safety boundary (pack_card MUST be forbidden to AI tool executor!)
        await assert.rejects(() => executeAgentTool(dirs, refConfig, 'pack_card', { repo_id: 'test_char' }), /未授权/);
        assert.equal(info.id, 'rp-studio-bridge');

        // 6. Test global usage ledger (record, backfill + dedupe from multi-swipe chat, hour/day/month query, CSV)
        const nowTs = Date.now();
        const chatWithTelemetry = [
            JSON.stringify({ user_name: 'U', character_name: 'C', chat_metadata: {} }),
            JSON.stringify({
                is_user: false,
                mes: 'dummy',
                swipe_id: 1,
                swipe_info: [
                    { extra: { rp_telemetry: { ts: nowTs - 7200_000, model: 'gemini-4-neon', source: 'makersuite', elapsedMs: 5000, usage: { promptTokens: 100000, cachedTokens: 90000, thoughtTokens: 1000, outputTokens: 1000 } } } },
                    { extra: { rp_telemetry: { ts: nowTs - 3600_000, model: 'gemini-4-hydrogen', source: 'makersuite', elapsedMs: 3000, usage: { promptTokens: 50000, cachedTokens: 45000, thoughtTokens: 0, outputTokens: 2000 } } } },
                ],
                extra: { rp_telemetry: { ts: nowTs - 3600_000, model: 'gemini-4-hydrogen', source: 'makersuite', elapsedMs: 3000, usage: { promptTokens: 50000, cachedTokens: 45000, thoughtTokens: 0, outputTokens: 2000 } } },
            }),
        ];
        await fs.writeFile(path.join(chatDir, 'usage_test.jsonl'), chatWithTelemetry.join('\n') + '\n', 'utf8');

        const bf1 = await backfillUsageFromChats(dirs);
        assert.equal(bf1.added, 2); // Deduplicated swipe_info[1] + msg.extra!
        const bf2 = await backfillUsageFromChats(dirs);
        assert.equal(bf2.added, 0); // Idempotent!

        await appendUsageRecord(dirs, {
            ts: nowTs - 60_000,
            model: 'gemini-4-neon',
            source: 'makersuite',
            type: 'normal',
            promptTokens: 100000,
            cachedTokens: 0,
            thoughtTokens: 0,
            outputTokens: 1000,
        });

        const uQuery = await queryUsageSummary(dirs, { preset: '24h', group_by: 'hour' });
        assert.equal(uQuery.totals.calls, 3);
        assert.equal(uQuery.by_model.length, 2);
        // Check exact Neon uncached cost ($0.30 + $0.015 = $0.315) + Neon cached ($0.03 + $0.0135 + $0.03 = $0.0735) + Hydrogen ($0.0075 + $0.003375 + $0.015 = $0.025875)
        assert.ok(Math.abs(uQuery.totals.totalCost - (0.315 + 0.0735 + 0.025875)) < 0.0005);

        const csvRes = await exportUsageCsv(dirs, { preset: '24h', group_by: 'hour' });
        assert.ok(csvRes.csv.startsWith('period,calls,'));
        assert.ok(csvRes.row_count >= 1);

        // Verify plugin init registers routes on a mock router
        const registeredRoutes = [];
        const mockRouter = {
            get: p => registeredRoutes.push(`GET ${p}`),
            post: p => registeredRoutes.push(`POST ${p}`),
        };
        await init(mockRouter);
        assert.ok(registeredRoutes.includes('GET /health'));
        assert.ok(registeredRoutes.includes('POST /tool'));
        assert.ok(registeredRoutes.includes('POST /repo/pack'));
        assert.ok(registeredRoutes.includes('POST /usage/record'));
        assert.ok(registeredRoutes.includes('POST /usage/query'));
        assert.ok(registeredRoutes.includes('POST /chats/recall'));

        console.log(`ALL RP-STUDIO VERIFICATION TESTS PASSED (${registeredRoutes.length} routes verified)!`);
    } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
    }
}

main().catch(err => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
