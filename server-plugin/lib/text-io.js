import fs from 'node:fs/promises';
import path from 'node:path';

export const PLAIN_TEXT_EXTS = new Set([
    '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml',
    '.xml', '.csv', '.tsv', '.log', '.ini', '.toml', '.rst', '.org',
]);

export function isPlainTextFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    return PLAIN_TEXT_EXTS.has(ext);
}

/**
 * Detect binary content from the first chunk of a buffer (allowing UTF-16 BOM).
 */
export function looksBinary(buf) {
    if (buf.length === 0) return false;
    // Allow UTF-16 LE/BE BOM
    if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
        return false;
    }
    const sampleLen = Math.min(buf.length, 4096);
    let nulCount = 0;
    for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) nulCount++;
    }
    return nulCount > 0;
}

/**
 * Decode text buffer automatically supporting UTF-8 (with/without BOM), UTF-16LE/BE, and GB18030/GBK.
 */
export function decodeTextBuffer(buf) {
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
        return { encoding: 'utf-8-bom', text: new TextDecoder('utf-8').decode(buf.subarray(3)) };
    }
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
        return { encoding: 'utf-16le', text: new TextDecoder('utf-16le').decode(buf.subarray(2)) };
    }
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
        return { encoding: 'utf-16be', text: new TextDecoder('utf-16be').decode(buf.subarray(2)) };
    }

    // Strict UTF-8 first
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
        return { encoding: 'utf-8', text };
    } catch {
        // Fallback to GB18030 (superset of GBK / GB2312, very common for Chinese novels)
        try {
            const text = new TextDecoder('gb18030', { fatal: false }).decode(buf);
            return { encoding: 'gb18030', text };
        } catch {
            return { encoding: 'utf-8-lossy', text: new TextDecoder('utf-8', { fatal: false }).decode(buf) };
        }
    }
}

export async function readPlainTextFile(filePath, maxBytes = 25 * 1024 * 1024) {
    const st = await fs.stat(filePath);
    if (st.size > maxBytes) {
        throw new Error(`文件过大（${Math.round(st.size / (1024 * 1024))} MB，上限 ${Math.round(maxBytes / (1024 * 1024))} MB）。请先拆分文件。`);
    }
    const buf = await fs.readFile(filePath);
    if (looksBinary(buf)) {
        throw new Error(`该文件看起来是二进制文件，不支持作为纯文本读取: ${path.basename(filePath)}`);
    }
    return { ...decodeTextBuffer(buf), size: st.size };
}

const HEADING_PATTERNS = [
    /^\s*#{1,4}\s+\S+/,                                                     // Markdown headings
    /^\s*第[零一二三四五六七八九十百千万两0-9]+[卷部篇回章节幕集话](?:$|[\s：:·—\-、，,（(【\[].*)$/, // Chinese chapter/volume headings
    /^\s*(?:序章|序幕|楔子|引子|尾声|终章|番外|后记|间章|幕间)(?:$|[\s：:·—\-].*)$/, // Special Chinese sections
    /^\s*(?:Chapter|Part|Volume|Book|Act|Prologue|Epilogue)\s+[0-9IVXivx]+.*$/i, // English chapters
];

/**
 * Scan a plain-text novel/doc for chapter or section headings with 1-based line numbers.
 */
export function extractOutline(text, maxHeadings = 200) {
    const lines = text.split(/\r?\n/);
    const headings = [];
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i].trim();
        if (!raw || raw.length > 90) continue;
        if (HEADING_PATTERNS.some(re => re.test(raw))) {
            headings.push({ line: i + 1, title: raw });
            if (headings.length >= maxHeadings) break;
        }
    }
    return {
        total_lines: lines.length,
        heading_count: headings.length,
        truncated: headings.length >= maxHeadings,
        headings,
    };
}
