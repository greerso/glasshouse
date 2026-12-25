import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildZip, wrapDocumentXml } from '../../test/docxFixture.ts';
import {
    extractMinutesText,
    extractPdfText,
    sniffMinutesFormat,
    UnparseableMinutesError,
} from './pdftext.ts';
import { isMinutesLike, parseMinutesText } from './parse.ts';

const dir = dirname(fileURLToPath(import.meta.url));
const june9Pdf = readFileSync(join(dir, '../../../docs/research/minutes/2026-06-09-boma.pdf'));

function fakeSpawn(
    calls: { cmd: string; args: string[] }[],
    stdout = 'layout text',
    code = 0,
    stderr = '',
) {
    return (cmd: string, args: string[]) => {
        calls.push({ cmd, args });
        const child = new EventEmitter() as EventEmitter & {
            stdout: Readable;
            stderr: Readable;
        };
        child.stdout = Readable.from([stdout]);
        child.stderr = Readable.from([stderr]);
        child.stdout.on('end', () => queueMicrotask(() => child.emit('close', code)));
        return child;
    };
}

test('extractPdfText runs pdftotext -layout file -', async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const text = await extractPdfText(new Uint8Array([37, 80, 68, 70]), fakeSpawn(calls) as never);
    assert.equal(text, 'layout text');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'pdftotext');
    assert.equal(calls[0].args[0], '-layout');
    assert.match(calls[0].args[1], /doc\.pdf$/);
    assert.equal(calls[0].args[2], '-');
});

test('June 9 PDF pdftotext -layout yields 10 vote blocks', async () => {
    const text = await extractPdfText(june9Pdf);
    assert.equal(isMinutesLike(text), true);
    assert.equal(parseMinutesText(text).votes.length, 10);
});

test('sniffMinutesFormat distinguishes pdf, zip, and unknown bytes', () => {
    assert.equal(sniffMinutesFormat(new Uint8Array([])), 'unknown');
    assert.equal(sniffMinutesFormat(new Uint8Array([37, 80, 68, 70])), 'pdf');
    assert.equal(sniffMinutesFormat(Buffer.from('   \r\n%PDF-1.7\n')), 'pdf');
    assert.equal(sniffMinutesFormat(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00])), 'zip');
    assert.equal(sniffMinutesFormat(Buffer.from('<!DOCTYPE html><html>404</html>')), 'unknown');
    assert.equal(sniffMinutesFormat(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])), 'unknown');
});

test('extractMinutesText routes .docx to built-in extractor without calling pdftotext', async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const docx = buildZip([
        {
            name: 'word/document.xml',
            data: wrapDocumentXml('<w:p><w:r><w:t>The motion carried unanimously.</w:t></w:r></w:p>'),
            method: 8,
            useDataDescriptor: true,
        },
    ]);
    const res = await extractMinutesText(docx, fakeSpawn(calls) as never);
    assert.equal(calls.length, 0);
    assert.deepEqual(res, {
        ok: true,
        format: 'docx',
        text: 'The motion carried unanimously.',
    });
});

test('extractMinutesText classifies damaged PDF as pdf-extract-failed', async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const res = await extractMinutesText(
        Buffer.from('%PDF-1.4\ntruncated xref'),
        fakeSpawn(calls, '', 1, 'Syntax Error: Couldn\'t find trailer dictionary') as never,
    );
    assert.equal(calls.length, 1);
    assert.equal(res.ok, false);
    if (!res.ok) {
        assert.equal(res.format, 'pdf');
        assert.equal(res.reason, 'pdf-extract-failed');
        assert.match(res.detail, /pdftotext exited 1/);
        assert.match(res.detail, /trailer dictionary/);
    }
});

test('extractMinutesText never calls pdftotext for empty, HTML, or unknown binary bytes', async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const samples = [
        new Uint8Array([]),
        Buffer.from('<html><body>502 Bad Gateway</body></html>'),
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ];

    for (const sample of samples) {
        const res = await extractMinutesText(sample, fakeSpawn(calls) as never);
        assert.equal(res.ok, false);
        if (!res.ok) {
            assert.equal(res.format, 'unknown');
            assert.equal(res.reason, 'unsupported-format');
        }
    }
    assert.equal(calls.length, 0);
});

test('extractMinutesText rethrows spawn errors like ENOENT instead of classifying as unparseable', async () => {
    const spawnErr = () => {
        const child = new EventEmitter() as EventEmitter & { stdout: null; stderr: null };
        child.stdout = null;
        child.stderr = null;
        queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn pdftotext ENOENT'), { code: 'ENOENT' })));
        return child;
    };

    await assert.rejects(
        () => extractMinutesText(Buffer.from('%PDF-1.7\n'), spawnErr as never),
        /ENOENT/,
    );
});

test('extractPdfText throws UnparseableMinutesError on unsupported bytes', async () => {
    await assert.rejects(
        () => extractPdfText(Buffer.from('<!DOCTYPE html>not a pdf')),
        (err: unknown) => {
            assert.ok(err instanceof UnparseableMinutesError);
            assert.equal(err.format, 'unknown');
            assert.equal(err.reason, 'unsupported-format');
            return true;
        },
    );
});

test('extractMinutesText throws on signal-killed pdftotext instead of classifying as unparseable', async () => {
    const killedSpawn = (signal?: NodeJS.Signals) => () => {
        const child = new EventEmitter() as EventEmitter & { stdout: Readable; stderr: Readable };
        child.stdout = Readable.from(['']);
        child.stderr = Readable.from(['']);
        child.stdout.on('end', () => queueMicrotask(() => child.emit('close', null, signal)));
        return child;
    };

    await assert.rejects(
        () => extractMinutesText(Buffer.from('%PDF-1.7\n'), killedSpawn('SIGKILL') as never),
        /pdftotext terminated by signal SIGKILL/,
    );
    await assert.rejects(
        () => extractMinutesText(Buffer.from('%PDF-1.7\n'), killedSpawn(undefined) as never),
        /pdftotext terminated by signal unknown/,
    );
});

test('extractMinutesText caps long pdftotext stderr in detail at 500 chars', async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const longStderr = 'X'.repeat(800);
    const res = await extractMinutesText(
        Buffer.from('%PDF-1.4\ncorrupt'),
        fakeSpawn(calls, '', 1, longStderr) as never,
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
        assert.equal(res.reason, 'pdf-extract-failed');
        assert.equal(res.detail, `pdftotext exited 1: ${'X'.repeat(500)}...`);
    }
});
