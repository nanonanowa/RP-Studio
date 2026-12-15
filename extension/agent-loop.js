import { addOneMessage, Generate, isGenerating, saveChatConditional } from '/script.js';
import { getContext } from '/scripts/extensions.js';
import { getMessageTimeStamp } from '/scripts/RossAscends-mods.js';
import { bridgeApi } from './api.js';
import { isCompactDraftRunning } from './compaction.js';
import { refreshAllPlayAssist } from './play-assist.js';

const META_KEY = 'rp_studio';
const TOOL_FENCE_RE = /^[ \t]*```rp-tool[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*(?=\r?$)/gmi;
const WORKSPACE_TOOLS = new Set([
    'create_worldbook', 'list_files', 'read_file', 'search_workspace',
    'patch_file', 'write_file', 'delete_file', 'validate_workspace', 'git_diff',
]);
const WRITE_TOOLS = new Set(['patch_file', 'write_file', 'delete_file', 'create_worldbook']);
const MAX_RESULT_CHARS_PER_CALL = 28000;
const MAX_ALLOWED_STEPS = 9999;
const DEFAULT_MAX_STEPS = 20;

let stepCount = 0;
let touchedFilesInRun = false;
let runningTools = false;
let stoppedByUser = false;
let pausedToolBatch = null; // { chatId, calls }
const handledReplies = new WeakSet();
let onAgentStateChange = () => {};

export function setAgentStateListener(fn) {
    onAgentStateChange = fn;
}

function clampMaxSteps(value) {
    const n = Math.trunc(Number(value));
    if (!Number.isFinite(n) || n < 1) return DEFAULT_MAX_STEPS;
    return Math.min(MAX_ALLOWED_STEPS, n);
}

export function getAgentConfig(context = getContext()) {
    const raw = context?.chatMetadata?.[META_KEY];
    return {
        agentEnabled: Boolean(raw?.agentEnabled),
        repoId: typeof raw?.repoId === 'string' ? raw.repoId : '',
        avatar: typeof raw?.avatar === 'string' ? raw.avatar : '',
        maxSteps: raw?.maxSteps !== undefined ? clampMaxSteps(raw.maxSteps) : DEFAULT_MAX_STEPS,
    };
}

export async function saveAgentConfig(partial, context = getContext()) {
    if (!context?.chatMetadata) throw new Error('当前没有打开的聊天。');
    const prev = getAgentConfig(context);
    const next = { ...prev, ...partial };
    next.maxSteps = clampMaxSteps(next.maxSteps);
    context.chatMetadata[META_KEY] = next;
    context.chatMetadata.tainted = true;
    await context.saveMetadata();
    onAgentStateChange();
    return context.chatMetadata[META_KEY];
}

export function getAgentRuntimeStatus() {
    const context = getContext();
    const cfg = getAgentConfig(context);
    return {
        ...cfg,
        runningTools,
        stepCount,
        hasPausedBatch: Boolean(pausedToolBatch && pausedToolBatch.chatId === context?.chatId),
    };
}

/**
 * Static tool catalog injected once into the system prompt when Agent Mode is enabled.
 * Kept byte-stable across all turns of an editing session to maximize Gemini 4 95% implicit cache hits!
 */
function buildAgentSystemBlock(cfg) {
    return [
        '',
        '=== RP STUDIO 制卡/改卡工具协议（已启用）===',
        `当前绑定工作区 repo_id: "${cfg.repoId || '(未绑定，可先 list_repos 或让用户在 RP Studio 面板解包/新建)'}"` +
            (cfg.avatar ? ` | 对应角色卡: "${cfg.avatar}"` : ''),
        '你可以像 Coding Agent 一样分步调查并修改角色卡、世界书、正则与酒馆助手脚本。你的修改只会写入本地 Git 暂存工作区，不会直接覆盖酒馆活卡（最终由用户审查 Diff 后确认写回）。',
        '',
        '【调用格式】需要调用工具时，在回复中输出一个或多个独占行的 ```rp-tool JSON 代码块（单轮可并行输出 1~6 个块以减少往返）：',
        '```rp-tool',
        '{"tool": "工具名", "args": { ... }}',
        '```',
        '注意：调用工具的那一轮只需简短说明意图 + 输出 rp-tool 块，然后停下来等待工具返回；不要编造工具结果。全部调查与修改完成后，不再输出 rp-tool 块，直接给出清晰中文总结并提醒用户去 RP Studio 审查 Diff。',
        '',
        '【可用工具清单】',
        '1. 卡包工作区（省略 repo_id 时自动使用当前绑定工作区）：',
        '   - list_cards() / list_worlds() / list_repos()',
        '   - list_files({ repo_id? }) — 列出工作区全部文件（card/*.md, worldbooks/*/entries/*.md, scripts/*.json, taste/taste-anchors.md）',
        '   - read_file({ repo_id?, rel_path, start_line?, end_line? })',
        '   - search_workspace({ repo_id?, query, max_matches? })',
        '   - patch_file({ repo_id?, rel_path, target, replacement }) — 推荐！局部精准替换，生成干净 Diff',
        '   - write_file({ repo_id?, rel_path, content }) — 新建或覆盖文件（新增世界书条目放 worldbooks/<dir>/entries/<uid>_<名称>.md，顶部必须带 ---json ... --- 元数据块）',
        '   - delete_file({ repo_id?, rel_path }) — 删除废弃世界书条目或备选开场白',
        '   - create_worldbook({ repo_id?, name, bind_mode?: "primary"|"extra"|"embedded" }) — 新建世界书',
        '   - validate_workspace({ repo_id? }) — 校验世界书元数据、正则与脚本语法',
        '   - git_diff({ repo_id? }) — 查看当前未提交改动',
        '2. RP 聊天记录与轨迹分析（只读，含全部 swipes 初稿/定稿与 OOC 讨论）：',
        '   - list_chats({ avatar })',
        '   - inspect_chat_index({ avatar, chat_file, anchor_step? }) — 先用这个！一次列出多 Swipe 楼层、⭐ 书签楼层、疑似 OOC 楼层与进度锚点',
        '   - search_chat({ avatar, chat_file, query, search_swipes?: true })',
        '   - read_chat_floors({ avatar, chat_file, start, end, include_swipes?: true }) — 精读楼层并对比初稿 swipe 0 与最终选中 swipe',
        '3. 用户配置的只读参考库（小说/设定集，不假设目录结构）：',
        '   - list_ref_roots() — 列出已挂载目录别名',
        '   - browse_ref_dir({ root_id, subdir?, max_entries? }) — 逐层浏览文件夹',
        '   - find_ref_files({ query, root_id? }) — 按文件名/路径模糊查找',
        '   - grep_refs({ query, root_id?, subpath?, max_matches? }) — 限定目录或文件搜正文',
        '   - outline_ref_file({ root_id, rel_path }) — 扫描大纯文本章节目录与行号',
        '   - read_ref_slice({ root_id, rel_path, start_line, end_line }) — 按行号分页精读',
        '',
        '【改卡原则】',
        '- 从聊天记录提炼用户 Taste 时，优先对比初稿 vs OOC 吐槽 vs 定稿，提炼具象的正反对照范例（写入 taste/taste-anchors.md 和 card/mes_example.md），不要只堆砌机械禁令。',
        '- 当主世界书与卡内嵌入世界书同源时，工作区已自动收敛为单份主世界书（pack 写回时会自动镜像同步进 PNG 的 character_book），只需修改主世界书即可，不要手动再建重复的 _embedded 副本。',
        '- 修改完成后建议调用 validate_workspace 确认正则/世界书/脚本零报错。',
        '=== 协议结束 ===',
    ].join('\n');
}

export function parseToolBlocks(messageText) {
    const calls = [];
    const text = String(messageText ?? '');
    for (const match of text.matchAll(TOOL_FENCE_RE)) {
        try {
            const parsed = JSON.parse(match[1]);
            const items = Array.isArray(parsed) ? parsed : [parsed];
            for (const item of items) {
                if (item && typeof item.tool === 'string' && item.tool.trim()) {
                    calls.push({ tool: item.tool.trim(), args: item.args && typeof item.args === 'object' ? item.args : {} });
                }
            }
        } catch (err) {
            calls.push({ tool: '__parse_error__', args: { raw: match[1].slice(0, 300), error: err.message } });
        }
    }
    return calls.slice(0, 8);
}

function formatToolResultsMessage(results) {
    const blocks = results.map((r, idx) => {
        const header = `[#${idx + 1} ${r.tool}] ${r.ok ? 'OK' : 'ERROR'}`;
        const raw = JSON.stringify(r.ok ? r.data : { error: r.error }, null, 2);
        const clipped = raw.length > MAX_RESULT_CHARS_PER_CALL
            ? `${raw.slice(0, MAX_RESULT_CHARS_PER_CALL)}\n... (已截断，原长 ${raw.length} 字符，请缩小读取范围)`
            : raw;
        return `${header}\n\`\`\`json\n${clipped}\n\`\`\``;
    });
    return `【RP Studio 工具执行结果】请基于以下真实返回继续完成任务；如还需查/改请继续输出 rp-tool 块，否则直接向用户汇报。\n\n${blocks.join('\n\n')}`;
}

async function appendToolResultMessage(context, msgBody, summaryText) {
    const message = {
        name: context.name1 || 'User',
        is_user: true,
        is_system: false,
        send_date: getMessageTimeStamp(),
        mes: msgBody,
        extra: {
            rp_tool_result: true,
            rp_tool_summary: summaryText,
        },
    };
    context.chat.push(message);
    context.chatMetadata.tainted = true;
    addOneMessage(message);
    refreshAllPlayAssist();
    await saveChatConditional();
}

async function executeBatchAndContinue(calls) {
    const context = getContext();
    if (!context?.chatId) return;
    const cfg = getAgentConfig(context);
    if (!cfg.agentEnabled) return;

    runningTools = true;
    onAgentStateChange();

    let shouldTriggerNext = false;
    try {
        const results = await Promise.all(calls.map(async call => {
            if (call.tool === '__parse_error__') {
                return { tool: 'parse_error', ok: false, error: `rp-tool JSON 格式错误: ${call.args.error}` };
            }
            const args = { ...call.args };
            if (WORKSPACE_TOOLS.has(call.tool) && !args.repo_id && cfg.repoId) {
                args.repo_id = cfg.repoId;
            }
            if (WRITE_TOOLS.has(call.tool)) touchedFilesInRun = true;
            try {
                const data = await bridgeApi.executeTool(call.tool, args);
                return { tool: call.tool, ok: true, data };
            } catch (err) {
                return { tool: call.tool, ok: false, error: err.message };
            }
        }));

        const afterCtx = getContext();
        if (afterCtx?.chatId !== context.chatId || stoppedByUser) return;

        const summaryText = results
            .map(r => `${r.tool}(${r.ok ? '✓' : '✗'})`)
            .join(' · ');
        const msgBody = formatToolResultsMessage(results);

        await appendToolResultMessage(
            afterCtx,
            msgBody,
            `RP Studio 工具执行（第 ${stepCount} 步）：${summaryText}（点击展开）`,
        );
        shouldTriggerNext = true;
    } finally {
        // CRITICAL: release runningTools BEFORE triggering Generate(),
        // because ST emits the next turn's GENERATION_ENDED BEFORE Generate() resolves!
        runningTools = false;
        onAgentStateChange();
    }

    if (shouldTriggerNext && !stoppedByUser) {
        setTimeout(() => {
            if (stoppedByUser || isGenerating()) return;
            Generate('normal', { automatic_trigger: true }).catch(err => {
                console.error('[rp-studio] next agent turn failed:', err);
                toastr.error(`自动继续下一轮失败：${err.message}`, 'RP Studio');
            });
        }, 60);
    }
}

export async function resumePausedTools() {
    const context = getContext();
    if (!pausedToolBatch || pausedToolBatch.chatId !== context?.chatId) return;
    if (isGenerating() || runningTools) throw new Error('当前正在生成或执行工具中。');
    const calls = pausedToolBatch.calls;
    pausedToolBatch = null;
    stepCount = 1;
    onAgentStateChange();
    await executeBatchAndContinue(calls);
}

export function initAgentLoop() {
    const { eventSource, eventTypes } = getContext();

    // Inject static tool protocol into system prompt BEFORE SPreset / FinalRequestProcessing (keeps 95% cache!)
    eventSource.makeFirst(eventTypes.CHAT_COMPLETION_PROMPT_READY, eventData => {
        if (!eventData || eventData.dryRun || isCompactDraftRunning() || !Array.isArray(eventData.chat) || eventData.chat.length === 0) return;
        const cfg = getAgentConfig();
        if (!cfg.agentEnabled) return;

        const block = buildAgentSystemBlock(cfg);
        const first = eventData.chat[0];
        if (first && first.role === 'system') {
            if (Array.isArray(first.content)) {
                first.content = [...first.content, { type: 'text', text: block }];
            } else {
                first.content = `${String(first.content ?? '')}\n${block}`;
            }
        } else {
            eventData.chat.unshift({ role: 'system', content: block.trim() });
        }
    });

    eventSource.on(eventTypes.GENERATION_STARTED, (_type, _options, dryRun) => {
        if (!dryRun) stoppedByUser = false;
    });

    // Reset step counter whenever user manually sends a new turn
    eventSource.on(eventTypes.MESSAGE_SENT, () => {
        stepCount = 0;
        touchedFilesInRun = false;
        stoppedByUser = false;
        pausedToolBatch = null;
        onAgentStateChange();
    });

    // After AI finishes generating, inspect for ```rp-tool blocks and run parasitic tool loop
    eventSource.on(eventTypes.GENERATION_ENDED, async () => {
        await Promise.resolve(); // allow GENERATION_STOPPED to flush if aborted
        if (stoppedByUser || isCompactDraftRunning()) return;
        const context = getContext();
        const cfg = getAgentConfig(context);
        if (!cfg.agentEnabled || runningTools) return;

        const stream = context?.streamingProcessor;
        if (stream?.isStopped || stream?.abortController?.signal?.aborted) return;

        const reply = context?.chat?.at(-1);
        if (!reply || reply.is_user || reply.is_system) return;
        if (handledReplies.has(reply)) return;

        const calls = parseToolBlocks(reply.mes);
        if (calls.length === 0) {
            if (touchedFilesInRun) {
                touchedFilesInRun = false;
                toastr.success('改卡 Agent 已完成改动，打开「RP Studio → Diff」审查并一键写回酒馆。', 'RP Studio');
            }
            stepCount = 0;
            onAgentStateChange();
            return;
        }

        handledReplies.add(reply);

        if (stepCount >= cfg.maxSteps) {
            pausedToolBatch = { chatId: context.chatId, calls };
            onAgentStateChange();
            toastr.info(`已连续自动执行 ${cfg.maxSteps} 步工具并暂停。点击底部「继续执行工具」可继续。`, 'RP Studio');
            return;
        }

        stepCount++;
        onAgentStateChange();
        executeBatchAndContinue(calls).catch(err => {
            console.error('[rp-studio] agent loop failed:', err);
            toastr.error(`工具循环出错：${err.message}`, 'RP Studio');
        });
    });

    eventSource.on(eventTypes.GENERATION_STOPPED, () => {
        stoppedByUser = true;
        pausedToolBatch = null;
        stepCount = 0;
        onAgentStateChange();
    });

    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        stoppedByUser = false;
        pausedToolBatch = null;
        stepCount = 0;
        touchedFilesInRun = false;
        onAgentStateChange();
    });
}
