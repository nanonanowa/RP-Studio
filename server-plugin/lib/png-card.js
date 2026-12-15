import { Buffer } from 'node:buffer';
import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[n] = c >>> 0;
}

function crc32(buffers) {
    let c = 0xffffffff;
    for (const buf of buffers) {
        for (let i = 0; i < buf.length; i++) {
            c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
        }
    }
    return (c ^ 0xffffffff) >>> 0;
}

export function extractPngChunks(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new Error('不是合法的 PNG 文件（文件头校验失败）。');
    }
    const chunks = [];
    let offset = 8;
    while (offset < buf.length) {
        if (offset + 12 > buf.length) {
            throw new Error(`PNG 数据块截断 (offset=${offset})。`);
        }
        const length = buf.readUInt32BE(offset);
        const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > buf.length) {
            throw new Error(`PNG 数据块 ${type} 长度越界。`);
        }
        chunks.push({ type, data: Buffer.from(buf.subarray(dataStart, dataEnd)) });
        offset = dataEnd + 4;
        if (type === 'IEND') break;
    }
    return chunks;
}

export function encodePngChunks(chunks) {
    const parts = [PNG_SIGNATURE];
    for (const chunk of chunks) {
        const typeBuf = Buffer.from(chunk.type, 'ascii');
        if (typeBuf.length !== 4) throw new Error(`非法 PNG chunk 类型: ${chunk.type}`);
        const dataBuf = Buffer.isBuffer(chunk.data) ? chunk.data : Buffer.from(chunk.data);
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32BE(dataBuf.length, 0);
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32([typeBuf, dataBuf]), 0);
        parts.push(lenBuf, typeBuf, dataBuf, crcBuf);
    }
    return Buffer.concat(parts);
}

function decodeTextChunk(data) {
    const nul = data.indexOf(0);
    if (nul === -1) return null;
    return {
        keyword: data.subarray(0, nul).toString('latin1'),
        text: data.subarray(nul + 1).toString('latin1'),
    };
}

function encodeTextChunk(keyword, text) {
    return {
        type: 'tEXt',
        data: Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(text, 'latin1')]),
    };
}

/**
 * Create a clean minimal placeholder PNG (128x128 subtle slate gradient) for newly created cards.
 */
export function createPlaceholderPng(width = 128, height = 128) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB color type
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const stride = 1 + width * 3;
    const raw = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++) {
        const rowOffset = y * stride;
        raw[rowOffset] = 0; // filter type None
        for (let x = 0; x < width; x++) {
            const p = rowOffset + 1 + x * 3;
            raw[p] = 44 + Math.floor((y / height) * 28);
            raw[p + 1] = 52 + Math.floor((x / width) * 32);
            raw[p + 2] = 74 + Math.floor(((x + y) / (width + height)) * 36);
        }
    }

    const idat = zlib.deflateSync(raw);
    return encodePngChunks([
        { type: 'IHDR', data: ihdr },
        { type: 'IDAT', data: idat },
        { type: 'IEND', data: Buffer.alloc(0) },
    ]);
}

/**
 * Read character card JSON from PNG buffer (V3 ccv3 takes precedence over V2 chara, matching SillyTavern).
 */
export function readCardFromPng(buffer) {
    const chunks = extractPngChunks(buffer);
    const textChunks = chunks
        .filter(c => c.type === 'tEXt')
        .map(c => decodeTextChunk(c.data))
        .filter(Boolean);

    const ccv3 = textChunks.find(c => c.keyword.toLowerCase() === 'ccv3');
    if (ccv3) {
        return JSON.parse(Buffer.from(ccv3.text, 'base64').toString('utf8'));
    }
    const chara = textChunks.find(c => c.keyword.toLowerCase() === 'chara');
    if (chara) {
        return JSON.parse(Buffer.from(chara.text, 'base64').toString('utf8'));
    }
    throw new Error('PNG 中未找到 chara 或 ccv3 角色卡元数据。');
}

/**
 * Write character card JSON into PNG buffer (writes both chara V2 and ccv3 V3 chunks, matching SillyTavern).
 */
export function writeCardToPng(buffer, cardObj) {
    const chunks = extractPngChunks(buffer);
    const filtered = chunks.filter(c => {
        if (c.type !== 'tEXt') return true;
        const decoded = decodeTextChunk(c.data);
        if (!decoded) return true;
        const kw = decoded.keyword.toLowerCase();
        return kw !== 'chara' && kw !== 'ccv3';
    });

    const v2Obj = structuredClone(cardObj);
    v2Obj.spec = 'chara_card_v2';
    v2Obj.spec_version = '2.0';
    const v2Base64 = Buffer.from(JSON.stringify(v2Obj), 'utf8').toString('base64');

    const v3Obj = structuredClone(cardObj);
    v3Obj.spec = 'chara_card_v3';
    v3Obj.spec_version = '3.0';
    const v3Base64 = Buffer.from(JSON.stringify(v3Obj), 'utf8').toString('base64');

    const iendIdx = filtered.findIndex(c => c.type === 'IEND');
    const insertAt = iendIdx === -1 ? filtered.length : iendIdx;
    filtered.splice(insertAt, 0, encodeTextChunk('chara', v2Base64), encodeTextChunk('ccv3', v3Base64));

    return encodePngChunks(filtered);
}
