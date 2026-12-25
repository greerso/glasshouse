import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractDocxText } from './docx.ts';

const PDF_MAGIC_SCAN_BYTES = 1024;
const MAX_PDFTOTEXT_STDERR_CHARS = 500;

export type MinutesDocumentFormat = 'pdf' | 'docx' | 'zip' | 'unknown';

export type MinutesUnparseableReason =
    | 'unsupported-format'
    | 'pdf-extract-failed'
    | 'docx-extract-failed';

export type ExtractMinutesResult =
    | { ok: true; format: 'pdf' | 'docx'; text: string }
    | {
        ok: false;
        format: MinutesDocumentFormat;
        reason: MinutesUnparseableReason;
        detail: string;
    };

export class UnparseableMinutesError extends Error {
    readonly format: MinutesDocumentFormat;
    readonly reason: MinutesUnparseableReason;
    readonly detail: string;

    constructor(format: MinutesDocumentFormat, reason: MinutesUnparseableReason, detail: string) {
        super(`unparseable minutes (${format}, ${reason}): ${detail}`);
        this.name = 'UnparseableMinutesError';
        this.format = format;
        this.reason = reason;
        this.detail = detail;
    }
}

export type PdfToTextSpawn = (
    command: string,
    args: readonly string[],
) => {
    stdout?: NodeJS.ReadableStream | null;
    stderr?: NodeJS.ReadableStream | null;
    on(event: 'close', listener: (code: number | null, signal?: NodeJS.Signals | null) => void): unknown;
    on(event: 'error', listener: (err: Error) => void): unknown;
};

export function sniffMinutesFormat(bytes: Uint8Array): 'pdf' | 'zip' | 'unknown' {
    if (bytes.length === 0) return 'unknown';

    // ZIP signatures (local file header PK\x03\x04, empty archive PK\x05\x06, spanned PK\x07\x08).
    if (
        bytes.length >= 4
        && bytes[0] === 0x50
        && bytes[1] === 0x4b
        && (
            (bytes[2] === 0x03 && bytes[3] === 0x04)
            || (bytes[2] === 0x05 && bytes[3] === 0x06)
            || (bytes[2] === 0x07 && bytes[3] === 0x08)
        )
    ) {
        return 'zip';
    }

    // %PDF at offset 0 (also matches short synthetic fixtures) or %PDF- within first 1024 bytes per PDF spec.
    if (
        bytes.length >= 4
        && bytes[0] === 0x25
        && bytes[1] === 0x50
        && bytes[2] === 0x44
        && bytes[3] === 0x46
    ) {
        return 'pdf';
    }
    const head = Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        Math.min(bytes.byteLength, PDF_MAGIC_SCAN_BYTES),
    );
    if (head.indexOf('%PDF-') !== -1) return 'pdf';

    return 'unknown';
}

function describeUnknownBytes(bytes: Uint8Array): string {
    if (bytes.length === 0) return 'empty attachment (0 bytes)';
    if (
        bytes.length >= 8
        && bytes[0] === 0xd0
        && bytes[1] === 0xcf
        && bytes[2] === 0x11
        && bytes[3] === 0xe0
        && bytes[4] === 0xa1
        && bytes[5] === 0xb1
        && bytes[6] === 0x1a
        && bytes[7] === 0xe1
    ) {
        return `legacy OLE2 document (not PDF/DOCX, ${bytes.length} bytes)`;
    }
    const head = Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        Math.min(bytes.byteLength, 64),
    ).toString('latin1').trimStart();
    if (/^<!doctype\s+html\b|^<html\b/i.test(head)) {
        return `HTML document (not PDF/DOCX, ${bytes.length} bytes)`;
    }
    if (head.startsWith('{\\rtf')) {
        return `RTF document (not PDF/DOCX, ${bytes.length} bytes)`;
    }
    const magicHex = Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        Math.min(bytes.byteLength, 8),
    ).toString('hex');
    return `unsupported magic bytes 0x${magicHex} (${bytes.length} bytes)`;
}

export async function extractMinutesText(
    bytes: Uint8Array,
    spawnFn: PdfToTextSpawn = spawn,
): Promise<ExtractMinutesResult> {
    const kind = sniffMinutesFormat(bytes);
    if (kind === 'unknown') {
        return {
            ok: false,
            format: 'unknown',
            reason: 'unsupported-format',
            detail: describeUnknownBytes(bytes),
        };
    }

    if (kind === 'zip') {
        const res = extractDocxText(bytes);
        if (res.ok) return { ok: true, format: 'docx', text: res.text };
        return res;
    }

    const dir = await mkdtemp(join(tmpdir(), 'gh-minutes-'));
    const file = join(dir, 'doc.pdf');
    try {
        await writeFile(file, bytes);
        return await runPdfToText(file, spawnFn);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

export async function extractPdfText(
    bytes: Uint8Array,
    spawnFn: PdfToTextSpawn = spawn,
): Promise<string> {
    const result = await extractMinutesText(bytes, spawnFn);
    if (result.ok) return result.text;
    throw new UnparseableMinutesError(result.format, result.reason, result.detail);
}

async function readStream(stream: NodeJS.ReadableStream | null | undefined): Promise<string> {
    if (!stream) return '';
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8');
}

async function runPdfToText(
    file: string,
    spawnFn: PdfToTextSpawn,
): Promise<ExtractMinutesResult> {
    const child = spawnFn('pdftotext', ['-layout', file, '-']);
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal: signal ?? null }));
    });
    const [out, err, { code, signal }] = await Promise.all([
        readStream(child.stdout),
        readStream(child.stderr),
        closed,
    ]);
    if (code === null) {
        throw new Error(`pdftotext terminated by signal ${signal ?? 'unknown'}`);
    }
    if (code === 0) return { ok: true, format: 'pdf', text: out };
    const trimmedErr = err.trim();
    const cappedErr = trimmedErr.length > MAX_PDFTOTEXT_STDERR_CHARS
        ? `${trimmedErr.slice(0, MAX_PDFTOTEXT_STDERR_CHARS)}...`
        : trimmedErr;
    return {
        ok: false,
        format: 'pdf',
        reason: 'pdf-extract-failed',
        detail: `pdftotext exited ${code}${cappedErr ? `: ${cappedErr}` : ''}`,
    };
}
