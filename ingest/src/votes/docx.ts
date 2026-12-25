import { inflateRawSync } from 'node:zlib';

const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_EOCD_MIN_SIZE = 22;
const ZIP_MAX_COMMENT = 0xffff;
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP_FLAG_ENCRYPTED = 0x0001;

const WML_NAMESPACES = [
    'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
    'http://purl.oclc.org/ooxml/wordprocessingml/main',
];

export const MAX_DOCX_XML_BYTES = 50 * 1024 * 1024;

export type ExtractDocxResult =
    | { ok: true; text: string }
    | { ok: false; format: 'docx' | 'zip'; reason: 'unsupported-format' | 'docx-extract-failed'; detail: string };

type ZipEntry = {
    name: string;
    flags: number;
    method: number;
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
};

function findEocdOffset(buf: Buffer): number {
    if (buf.length < ZIP_EOCD_MIN_SIZE) return -1;
    const minOffset = Math.max(0, buf.length - ZIP_EOCD_MIN_SIZE - ZIP_MAX_COMMENT);
    for (let i = buf.length - ZIP_EOCD_MIN_SIZE; i >= minOffset; i--) {
        if (buf.readUInt32LE(i) !== ZIP_EOCD_SIG) continue;
        const commentLen = buf.readUInt16LE(i + 20);
        if (i + ZIP_EOCD_MIN_SIZE + commentLen === buf.length) return i;
    }
    return -1;
}

function normalizeZipPath(name: string): string {
    return name.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function findDocumentEntry(
    buf: Buffer,
): { ok: true; entry: ZipEntry | null; cdOffset: number } | { ok: false; detail: string } {
    const eocd = findEocdOffset(buf);
    if (eocd < 0) return { ok: false, detail: 'missing ZIP end-of-central-directory record' };

    const diskNumber = buf.readUInt16LE(eocd + 4);
    const cdDiskNumber = buf.readUInt16LE(eocd + 6);
    const diskEntryCount = buf.readUInt16LE(eocd + 8);
    const entryCount = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOffset = buf.readUInt32LE(eocd + 16);

    if (diskNumber !== 0 || cdDiskNumber !== 0) {
        return { ok: false, detail: 'multi-disk ZIP archive not supported' };
    }
    if (
        diskEntryCount === 0xffff
        || entryCount === 0xffff
        || cdSize === 0xffffffff
        || cdOffset === 0xffffffff
    ) {
        return { ok: false, detail: 'ZIP64 archive not supported' };
    }
    if (diskEntryCount !== entryCount) {
        return { ok: false, detail: 'corrupt ZIP EOCD entry count mismatch' };
    }
    const cdEnd = cdOffset + cdSize;
    if (cdOffset > eocd || cdEnd > eocd) {
        return { ok: false, detail: 'corrupt ZIP central directory bounds' };
    }

    let pos = cdOffset;
    let exactMatch: ZipEntry | null = null;
    let ciMatch: ZipEntry | null = null;

    for (let idx = 0; idx < entryCount; idx++) {
        if (pos + 46 > cdEnd) {
            return { ok: false, detail: 'truncated ZIP central directory' };
        }
        if (buf.readUInt32LE(pos) !== ZIP_CENTRAL_DIR_SIG) {
            return { ok: false, detail: 'invalid ZIP central directory entry signature' };
        }
        const flags = buf.readUInt16LE(pos + 8);
        const method = buf.readUInt16LE(pos + 10);
        const compressedSize = buf.readUInt32LE(pos + 20);
        const uncompressedSize = buf.readUInt32LE(pos + 24);
        const nameLen = buf.readUInt16LE(pos + 28);
        const extraLen = buf.readUInt16LE(pos + 30);
        const commentLen = buf.readUInt16LE(pos + 32);
        const localHeaderOffset = buf.readUInt32LE(pos + 42);

        const nextPos = pos + 46 + nameLen + extraLen + commentLen;
        if (nextPos > cdEnd) {
            return { ok: false, detail: 'truncated ZIP central directory metadata' };
        }

        const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
        const normalized = normalizeZipPath(rawName);
        if (normalized === 'word/document.xml') {
            exactMatch = {
                name: rawName,
                flags,
                method,
                compressedSize,
                uncompressedSize,
                localHeaderOffset,
            };
        } else if (!ciMatch && normalized.toLowerCase() === 'word/document.xml') {
            ciMatch = {
                name: rawName,
                flags,
                method,
                compressedSize,
                uncompressedSize,
                localHeaderOffset,
            };
        }
        pos = nextPos;
    }

    return { ok: true, entry: exactMatch ?? ciMatch, cdOffset };
}

function readZipEntryData(
    buf: Buffer,
    entry: ZipEntry,
    cdOffset: number,
    maxOutputBytes: number,
): { ok: true; data: Buffer } | { ok: false; detail: string } {
    if (
        entry.compressedSize === 0xffffffff
        || entry.uncompressedSize === 0xffffffff
        || entry.localHeaderOffset === 0xffffffff
    ) {
        return { ok: false, detail: 'ZIP64 entry not supported' };
    }
    if ((entry.flags & ZIP_FLAG_ENCRYPTED) !== 0) {
        return { ok: false, detail: 'word/document.xml is encrypted' };
    }
    if (entry.uncompressedSize > maxOutputBytes) {
        return { ok: false, detail: `word/document.xml exceeds ${maxOutputBytes}-byte cap` };
    }
    if (entry.method !== ZIP_METHOD_STORED && entry.method !== ZIP_METHOD_DEFLATE) {
        return { ok: false, detail: `unsupported ZIP compression method ${entry.method}` };
    }
    if (entry.localHeaderOffset + 30 > cdOffset) {
        return { ok: false, detail: 'word/document.xml local header out of bounds' };
    }
    if (buf.readUInt32LE(entry.localHeaderOffset) !== ZIP_LOCAL_HEADER_SIG) {
        return { ok: false, detail: 'invalid local file header signature for word/document.xml' };
    }

    const localNameLen = buf.readUInt16LE(entry.localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(entry.localHeaderOffset + 28);
    const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataStart > dataEnd || dataEnd > cdOffset) {
        return { ok: false, detail: 'word/document.xml data range out of bounds' };
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    if (entry.method === ZIP_METHOD_STORED) {
        if (entry.compressedSize !== entry.uncompressedSize) {
            return { ok: false, detail: 'stored word/document.xml size mismatch' };
        }
        if (compressed.length > maxOutputBytes) {
            return { ok: false, detail: `word/document.xml exceeds ${maxOutputBytes}-byte cap` };
        }
        return { ok: true, data: compressed };
    }

    try {
        const inflated = inflateRawSync(compressed, { maxOutputLength: maxOutputBytes });
        return { ok: true, data: inflated };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, detail: `failed to inflate word/document.xml: ${msg}` };
    }
}

function isValidXmlCodePoint(code: number): boolean {
    return Number.isFinite(code)
        && code >= 1
        && code <= 0x10ffff
        && (code < 0xd800 || code > 0xdfff);
}

function decodeXmlEntities(text: string): string {
    return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
        if (entity === 'amp') return '&';
        if (entity === 'lt') return '<';
        if (entity === 'gt') return '>';
        if (entity === 'quot') return '"';
        if (entity === 'apos') return "'";
        if (entity.startsWith('#x')) {
            const code = Number.parseInt(entity.slice(2), 16);
            return isValidXmlCodePoint(code) ? String.fromCodePoint(code) : full;
        }
        if (entity.startsWith('#')) {
            const code = Number.parseInt(entity.slice(1), 10);
            return isValidXmlCodePoint(code) ? String.fromCodePoint(code) : full;
        }
        return full;
    });
}

function findTagEnd(xml: string, start: number): number {
    let quote: string | null = null;
    for (let i = start; i < xml.length; i++) {
        const ch = xml[i];
        if (quote) {
            if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === '>') {
            return i;
        }
    }
    return -1;
}

function escapeRegex(literal: string): string {
    return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function detectWordPrefix(rawTag: string, tagPrefix: string): string | null {
    for (const ns of WML_NAMESPACES) {
        const escaped = escapeRegex(ns);
        const prefixed = rawTag.match(new RegExp(`xmlns:([A-Za-z_][\\w.-]*)=(["'])${escaped}\\2`));
        if (prefixed) return prefixed[1];
        const defaultNs = rawTag.match(new RegExp(`xmlns=(["'])${escaped}\\1`));
        if (defaultNs) return '';
    }
    return tagPrefix === 'w' ? 'w' : null;
}

export function parseDocumentXmlText(
    xmlInput: string,
): { ok: true; text: string } | { ok: false; detail: string } {
    const xml = xmlInput.startsWith('\uFEFF') ? xmlInput.slice(1) : xmlInput;
    const out: string[] = [];
    const paraStack: string[][] = [];
    const rowStack: string[][] = [];
    const cellStack: string[][] = [];

    let wPrefix: string | null = null;
    let sawWordRoot = false;
    let inText = false;
    let skipDepth = 0;

    function appendToPara(piece: string) {
        if (paraStack.length > 0) {
            paraStack[paraStack.length - 1].push(piece);
        } else {
            out.push(piece);
        }
    }

    function emitParagraph(line: string) {
        if (cellStack.length > 0) {
            cellStack[cellStack.length - 1].push(line);
        } else {
            out.push(line);
        }
    }

    let i = 0;
    const len = xml.length;
    while (i < len) {
        const lt = xml.indexOf('<', i);
        if (lt === -1) {
            if (inText && skipDepth === 0) appendToPara(decodeXmlEntities(xml.slice(i)));
            break;
        }
        if (lt > i && inText && skipDepth === 0) {
            appendToPara(decodeXmlEntities(xml.slice(i, lt)));
        }

        if (xml.startsWith('<!--', lt)) {
            const end = xml.indexOf('-->', lt + 4);
            if (end === -1) return { ok: false, detail: 'unterminated XML comment in word/document.xml' };
            i = end + 3;
            continue;
        }
        if (xml.startsWith('<![CDATA[', lt)) {
            const end = xml.indexOf(']]>', lt + 9);
            if (end === -1) return { ok: false, detail: 'unterminated CDATA section in word/document.xml' };
            if (inText && skipDepth === 0) appendToPara(xml.slice(lt + 9, end));
            i = end + 3;
            continue;
        }
        if (xml.startsWith('<?', lt)) {
            const end = xml.indexOf('?>', lt + 2);
            if (end === -1) return { ok: false, detail: 'unterminated XML processing instruction' };
            i = end + 2;
            continue;
        }
        if (xml.startsWith('<!', lt)) {
            const end = findTagEnd(xml, lt + 2);
            if (end === -1) return { ok: false, detail: 'unterminated XML declaration' };
            i = end + 1;
            continue;
        }

        const gt = findTagEnd(xml, lt + 1);
        if (gt === -1) return { ok: false, detail: 'unterminated XML tag in word/document.xml' };

        const raw = xml.slice(lt + 1, gt).trim();
        i = gt + 1;
        if (!raw) continue;

        const isClosing = raw.startsWith('/');
        const isSelfClosing = !isClosing && raw.endsWith('/');
        const nameMatch = raw.match(/^\/?([^\s/>]+)/);
        if (!nameMatch) continue;

        const tagName = nameMatch[1];
        const colon = tagName.indexOf(':');
        const prefix = colon >= 0 ? tagName.slice(0, colon) : '';
        const local = colon >= 0 ? tagName.slice(colon + 1) : tagName;

        const isWordTag = wPrefix === null ? prefix === 'w' : prefix === wPrefix;
        const isSkippedSubtree =
            (local === 'Fallback' && prefix !== '')
            || (isWordTag && local === 'del');
        if (isSkippedSubtree) {
            if (!isClosing && !isSelfClosing) skipDepth += 1;
            else if (isClosing && skipDepth > 0) skipDepth -= 1;
            continue;
        }
        if (skipDepth > 0) continue;

        if (!isClosing && local === 'document' && wPrefix === null) {
            const detected = detectWordPrefix(raw, prefix);
            if (detected !== null) {
                wPrefix = detected;
                sawWordRoot = true;
            }
            continue;
        }

        if (!isWordTag) continue;

        if (local === 'body') {
            sawWordRoot = true;
        } else if (local === 'p') {
            if (isSelfClosing) {
                emitParagraph('');
            } else if (!isClosing) {
                paraStack.push([]);
            } else {
                const finished = paraStack.pop();
                if (finished) emitParagraph(finished.join(''));
            }
        } else if (local === 't') {
            if (!isClosing && !isSelfClosing) inText = true;
            else if (isClosing) inText = false;
        } else if ((local === 'br' || local === 'cr') && !isClosing) {
            appendToPara('\n');
        } else if (local === 'tab' && !isClosing) {
            appendToPara('\t');
        } else if (local === 'noBreakHyphen' && !isClosing) {
            appendToPara('-');
        } else if (local === 'tr') {
            if (!isClosing && !isSelfClosing) {
                rowStack.push([]);
            } else if (isClosing) {
                const cells = rowStack.pop();
                if (cells) {
                    const rowLine = cells.join('\t');
                    if (cellStack.length > 0) cellStack[cellStack.length - 1].push(rowLine);
                    else out.push(rowLine);
                }
            }
        } else if (local === 'tc') {
            if (!isClosing && !isSelfClosing) {
                cellStack.push([]);
            } else if (isClosing) {
                const cellParas = cellStack.pop();
                if (cellParas && rowStack.length > 0) {
                    rowStack[rowStack.length - 1].push(cellParas.join('\n'));
                }
            }
        }
    }

    if (!sawWordRoot) {
        return { ok: false, detail: 'word/document.xml does not contain a WordprocessingML document root' };
    }
    if (inText || paraStack.length > 0 || rowStack.length > 0 || cellStack.length > 0 || skipDepth > 0) {
        return { ok: false, detail: 'truncated or unbalanced XML in word/document.xml' };
    }
    return { ok: true, text: out.join('\n') };
}

export function extractDocxText(
    bytes: Uint8Array,
    maxOutputBytes = MAX_DOCX_XML_BYTES,
): ExtractDocxResult {
    const buf = Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    const found = findDocumentEntry(buf);
    if (!found.ok) {
        return { ok: false, format: 'zip', reason: 'docx-extract-failed', detail: found.detail };
    }
    if (!found.entry) {
        return {
            ok: false,
            format: 'zip',
            reason: 'unsupported-format',
            detail: 'ZIP archive does not contain word/document.xml',
        };
    }

    const entryData = readZipEntryData(buf, found.entry, found.cdOffset, maxOutputBytes);
    if (!entryData.ok) {
        return { ok: false, format: 'docx', reason: 'docx-extract-failed', detail: entryData.detail };
    }

    const parsed = parseDocumentXmlText(entryData.data.toString('utf8'));
    if (!parsed.ok) {
        return { ok: false, format: 'docx', reason: 'docx-extract-failed', detail: parsed.detail };
    }
    return { ok: true, text: parsed.text };
}
