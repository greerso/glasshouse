import { deflateRawSync } from 'node:zlib';

export type ZipFileSpec = {
    name: string;
    data: Buffer | string;
    method?: 0 | 8;
    useDataDescriptor?: boolean;
    localExtra?: Buffer;
    centralExtra?: Buffer;
    overrideCompressed?: Buffer;
    overrideUncompressedSize?: number;
    flags?: number;
};

export function buildZip(entries: ZipFileSpec[], comment = ''): Uint8Array {
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
        const method = entry.method ?? 8;
        const compressed = entry.overrideCompressed
            ?? (method === 8 ? deflateRawSync(raw) : raw);
        const uncompressedSize = entry.overrideUncompressedSize ?? raw.length;
        const localExtra = entry.localExtra ?? Buffer.alloc(0);
        const centralExtra = entry.centralExtra ?? Buffer.alloc(0);
        const flags = (entry.flags ?? 0) | (entry.useDataDescriptor ? 0x0008 : 0);

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(flags, 6);
        localHeader.writeUInt16LE(method, 8);
        localHeader.writeUInt32LE(0, 14);
        localHeader.writeUInt32LE(entry.useDataDescriptor ? 0 : compressed.length, 18);
        localHeader.writeUInt32LE(entry.useDataDescriptor ? 0 : uncompressedSize, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(localExtra.length, 28);

        const dataDescriptor = entry.useDataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
        if (entry.useDataDescriptor) {
            dataDescriptor.writeUInt32LE(0x08074b50, 0);
            dataDescriptor.writeUInt32LE(0, 4);
            dataDescriptor.writeUInt32LE(compressed.length, 8);
            dataDescriptor.writeUInt32LE(uncompressedSize, 12);
        }

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(20, 4);
        centralHeader.writeUInt16LE(20, 6);
        centralHeader.writeUInt16LE(flags, 8);
        centralHeader.writeUInt16LE(method, 10);
        centralHeader.writeUInt32LE(0, 16);
        centralHeader.writeUInt32LE(compressed.length, 20);
        centralHeader.writeUInt32LE(uncompressedSize, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(centralExtra.length, 30);
        centralHeader.writeUInt16LE(0, 32);
        centralHeader.writeUInt32LE(offset, 42);

        const localChunk = Buffer.concat([localHeader, nameBuf, localExtra, compressed, dataDescriptor]);
        localParts.push(localChunk);
        centralParts.push(Buffer.concat([centralHeader, nameBuf, centralExtra]));
        offset += localChunk.length;
    }

    const centralDir = Buffer.concat(centralParts);
    const commentBuf = Buffer.from(comment, 'utf8');
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(commentBuf.length, 20);

    return new Uint8Array(Buffer.concat([...localParts, centralDir, eocd, commentBuf]));
}

export function wrapDocumentXml(bodyXml: string): string {
    return [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">',
        `<w:body>${bodyXml}</w:body>`,
        '</w:document>',
    ].join('');
}
