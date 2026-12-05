/**
 * Copyright (c) 2026 Deltax App
 * Licensed under the MIT License.
 * See LICENSE in the project root for license information.
 */

import { decompressBzip2 } from './bzip2';
import { decompressXz } from './xz';

export const MAX_PARTITION_RAW_BYTES = 128 * 1024 * 1024; // 128 MB Worker safety guard
export const TELEGRAM_RAW_LIMIT_BYTES = 48 * 1024 * 1024; // 48 MB raw -> gzip above this

export const PayloadOpType = {
  REPLACE: 0,
  REPLACE_BZ: 1,
  MOVE: 2,
  BSDIFF: 3,
  SOURCE_COPY: 4,
  SOURCE_BSDIFF: 5,
  REPLACE_XZ: 8,
  ZERO: 10,
  DISCARD: 11,
  ZSTD: 17,
} as const;

export interface PayloadExtent {
  startBlock: number;
  numBlocks: number;
}

export interface PayloadInstallOp {
  type: number;
  dataOffset: number;
  dataLength: number;
  dstExtents: PayloadExtent[];
}

export interface PayloadPartition {
  name: string;
  size: number;
  operations: PayloadInstallOp[];
  compressedBytes: number;
}

export interface PayloadManifest {
  url: string;
  totalZipSize: number;
  payloadStart: number;
  dataStart: number;
  blockSize: number;
  partitions: PayloadPartition[];
}

export type FetchLike = typeof fetch;

function readUint16LE(buf: Uint8Array, offset: number): number {
  return buf[offset] | (buf[offset + 1] << 8);
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16) | (buf[offset + 3] << 24)) >>> 0
  );
}

function readUint64LE(buf: Uint8Array, offset: number): number {
  const lo = readUint32LE(buf, offset);
  const hi = readUint32LE(buf, offset + 4);
  return hi * 0x100000000 + lo;
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
  );
}

function readUint64BE(buf: Uint8Array, offset: number): number {
  const hi = readUint32BE(buf, offset);
  const lo = readUint32BE(buf, offset + 4);
  return hi * 0x100000000 + lo;
}

function findSignatureBackwards(
  buf: Uint8Array,
  sig0: number,
  sig1: number,
  sig2: number,
  sig3: number
): number {
  for (let i = buf.length - 4; i >= 0; i--) {
    if (buf[i] === sig0 && buf[i + 1] === sig1 && buf[i + 2] === sig2 && buf[i + 3] === sig3) {
      return i;
    }
  }
  return -1;
}

/**
 * Fetches an inclusive byte range [start, end] from a URL.
 */
export async function fetchRange(
  url: string,
  start: number,
  end: number,
  fetchImpl: FetchLike = fetch
): Promise<Uint8Array> {
  const expectedLen = end - start + 1;
  const res = await fetchImpl(url, {
    cache: 'no-store',
    headers: {
      Range: `bytes=${start}-${end}`,
      'User-Agent': 'curl/8.5.0',
    },
  });
  if (res.status !== 206 && res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`HTTP Range request failed (${res.status}) for bytes=${start}-${end}`);
  }
  const contentLength = Number(res.headers.get('content-length') || '0');
  if (res.status === 200 && (contentLength === 0 || contentLength > 16 * 1024 * 1024)) {
    await res.body?.cancel().catch(() => {});
    throw new Error(
      `Upstream ignored Range header (HTTP 200, content-length=${contentLength}) for bytes=${start}-${end}`
    );
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (res.status === 200 && buf.length > expectedLen) {
    // Server ignored Range header on a small payload and returned full body
    return buf.subarray(start, end + 1);
  }
  return buf;
}

/**
 * Probes a URL to verify Range support and get total file size.
 */
export async function probeRemoteZip(
  url: string,
  fetchImpl: FetchLike = fetch
): Promise<{ totalSize: number }> {
  const headRes = await fetchImpl(url, {
    method: 'HEAD',
    cache: 'no-store',
    headers: { 'User-Agent': 'curl/8.5.0' },
  });
  await headRes.body?.cancel().catch(() => {});
  if (!headRes.ok) {
    throw new Error(`Unable to reach URL (HTTP ${headRes.status})`);
  }

  const acceptRanges = headRes.headers.get('accept-ranges')?.toLowerCase();
  const contentLength = Number(headRes.headers.get('content-length') || '0');

  if (acceptRanges === 'bytes' && contentLength > 0) {
    return { totalSize: contentLength };
  }

  // Fallback: probe with bytes=0-0
  const probeRes = await fetchImpl(url, {
    cache: 'no-store',
    headers: {
      Range: 'bytes=0-0',
      'User-Agent': 'curl/8.5.0',
    },
  });
  await probeRes.body?.cancel().catch(() => {});
  if (probeRes.status !== 206) {
    throw new Error('Remote server does not support HTTP Range requests (Accept-Ranges: bytes)');
  }
  const contentRange = probeRes.headers.get('content-range') || '';
  const match = contentRange.match(/bytes\s+\d+-\d+\/(\d+)/i);
  const totalSize = match ? Number(match[1]) : contentLength;
  if (!totalSize || Number.isNaN(totalSize)) {
    throw new Error('Could not determine remote ZIP Content-Length');
  }
  return { totalSize };
}

/**
 * Locates `payload.bin` inside a remote ZIP / ZIP64 archive using HTTP Range requests.
 */
export async function findPayloadOffset(
  url: string,
  fetchImpl: FetchLike = fetch
): Promise<{ totalZipSize: number; payloadStart: number }> {
  const { totalSize } = await probeRemoteZip(url, fetchImpl);
  const tailSize = Math.min(65536, totalSize);
  const tailStart = totalSize - tailSize;
  const tail = await fetchRange(url, tailStart, totalSize - 1, fetchImpl);

  const eocdIdx = findSignatureBackwards(tail, 0x50, 0x4b, 0x05, 0x06);
  if (eocdIdx === -1) {
    throw new Error('Invalid ZIP archive: EOCD signature not found');
  }

  let cdSize = readUint32LE(tail, eocdIdx + 12);
  let cdOffset = readUint32LE(tail, eocdIdx + 16);

  // Check for ZIP64 EOCD Locator (PK\x06\x07)
  const z64LocIdx = findSignatureBackwards(tail, 0x50, 0x4b, 0x06, 0x07);
  if (z64LocIdx !== -1 && (cdSize === 0xffffffff || cdOffset === 0xffffffff)) {
    const z64EocdOffset = readUint64LE(tail, z64LocIdx + 8);
    const z64Eocd = await fetchRange(url, z64EocdOffset, z64EocdOffset + 55, fetchImpl);
    if (z64Eocd[0] !== 0x50 || z64Eocd[1] !== 0x4b || z64Eocd[2] !== 0x06 || z64Eocd[3] !== 0x06) {
      throw new Error('Invalid ZIP64 EOCD signature');
    }
    cdSize = readUint64LE(z64Eocd, 40);
    cdOffset = readUint64LE(z64Eocd, 48);
  }

  if (cdSize > 4 * 1024 * 1024) {
    throw new Error(`Central Directory too large (${cdSize} bytes)`);
  }

  const cd = await fetchRange(url, cdOffset, cdOffset + cdSize - 1, fetchImpl);
  const decoder = new TextDecoder();
  let pos = 0;
  let payloadLfhOffset: number | null = null;

  while (pos + 46 <= cd.length) {
    if (cd[pos] !== 0x50 || cd[pos + 1] !== 0x4b || cd[pos + 2] !== 0x01 || cd[pos + 3] !== 0x02) {
      break;
    }
    const compMethod = readUint16LE(cd, pos + 10);
    const compSize32 = readUint32LE(cd, pos + 20);
    const uncompSize32 = readUint32LE(cd, pos + 24);
    const nameLen = readUint16LE(cd, pos + 28);
    const extraLen = readUint16LE(cd, pos + 30);
    const commentLen = readUint16LE(cd, pos + 32);
    const relOffset32 = readUint32LE(cd, pos + 42);

    const name = decoder.decode(cd.subarray(pos + 46, pos + 46 + nameLen));
    if (name === 'payload.bin' || name.endsWith('/payload.bin')) {
      if (compMethod !== 0) {
        throw new Error(
          `payload.bin is compressed (method ${compMethod}); only STORE (0) is supported`
        );
      }

      let offset = relOffset32;
      if (relOffset32 === 0xffffffff) {
        const extra = cd.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
        let epos = 0;
        while (epos + 4 <= extra.length) {
          const eid = readUint16LE(extra, epos);
          const esz = readUint16LE(extra, epos + 2);
          if (eid === 0x0001) {
            let fieldPos = epos + 4;
            if (uncompSize32 === 0xffffffff) fieldPos += 8;
            if (compSize32 === 0xffffffff) fieldPos += 8;
            offset = readUint64LE(extra, fieldPos);
            break;
          }
          epos += 4 + esz;
        }
      }
      payloadLfhOffset = offset;
      break;
    }

    pos += 46 + nameLen + extraLen + commentLen;
  }

  if (payloadLfhOffset === null) {
    throw new Error('payload.bin not found inside OTA ZIP');
  }

  const lfh = await fetchRange(url, payloadLfhOffset, payloadLfhOffset + 511, fetchImpl);
  if (lfh[0] !== 0x50 || lfh[1] !== 0x4b || lfh[2] !== 0x03 || lfh[3] !== 0x04) {
    throw new Error('Invalid ZIP Local File Header for payload.bin');
  }
  const lfhNameLen = readUint16LE(lfh, 26);
  const lfhExtraLen = readUint16LE(lfh, 28);
  const payloadStart = payloadLfhOffset + 30 + lfhNameLen + lfhExtraLen;

  return { totalZipSize: totalSize, payloadStart };
}

// --- Lightweight Protobuf Wire Parser for DeltaArchiveManifest ---

function readVarint(buf: Uint8Array, pos: number): [number, number] {
  let result = 0;
  let multiplier = 1;
  let i = pos;
  while (i < buf.length) {
    const byte = buf[i++];
    result += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      return [result, i];
    }
    multiplier *= 128;
  }
  throw new Error('Truncated protobuf varint');
}

function* iterProtoFields(
  buf: Uint8Array
): Generator<{ field: number; wireType: number; value: number | Uint8Array }> {
  let i = 0;
  while (i < buf.length) {
    const [tag, nextPos] = readVarint(buf, i);
    i = nextPos;
    const field = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      const [val, afterVal] = readVarint(buf, i);
      i = afterVal;
      yield { field, wireType, value: val };
    } else if (wireType === 2) {
      const [len, afterLen] = readVarint(buf, i);
      i = afterLen;
      yield { field, wireType, value: buf.subarray(i, i + len) };
      i += len;
    } else if (wireType === 1) {
      yield { field, wireType, value: buf.subarray(i, i + 8) };
      i += 8;
    } else if (wireType === 5) {
      yield { field, wireType, value: buf.subarray(i, i + 4) };
      i += 4;
    } else {
      throw new Error(`Unsupported protobuf wireType ${wireType}`);
    }
  }
}

function parseExtent(buf: Uint8Array): PayloadExtent {
  let startBlock = 0;
  let numBlocks = 0;
  for (const f of iterProtoFields(buf)) {
    if (f.field === 1 && typeof f.value === 'number') startBlock = f.value;
    else if (f.field === 2 && typeof f.value === 'number') numBlocks = f.value;
  }
  return { startBlock, numBlocks };
}

function parseInstallOp(buf: Uint8Array): PayloadInstallOp {
  let type = 0;
  let dataOffset = 0;
  let dataLength = 0;
  const dstExtents: PayloadExtent[] = [];

  for (const f of iterProtoFields(buf)) {
    if (f.field === 1 && typeof f.value === 'number') type = f.value;
    else if (f.field === 2 && typeof f.value === 'number') dataOffset = f.value;
    else if (f.field === 3 && typeof f.value === 'number') dataLength = f.value;
    else if (f.field === 4 && f.value instanceof Uint8Array) {
      dstExtents.push(parseExtent(f.value));
    }
  }
  return { type, dataOffset, dataLength, dstExtents };
}

function parsePartitionUpdate(buf: Uint8Array, textDecoder: TextDecoder): PayloadPartition {
  let name = '';
  let size = 0;
  const operations: PayloadInstallOp[] = [];
  let compressedBytes = 0;

  for (const f of iterProtoFields(buf)) {
    if (f.field === 1 && f.value instanceof Uint8Array) {
      name = textDecoder.decode(f.value);
    } else if (f.field === 7 && f.value instanceof Uint8Array) {
      for (const nf of iterProtoFields(f.value)) {
        if (nf.field === 1 && typeof nf.value === 'number') {
          size = nf.value;
        }
      }
    } else if (f.field === 8 && f.value instanceof Uint8Array) {
      const op = parseInstallOp(f.value);
      operations.push(op);
      compressedBytes += op.dataLength;
    }
  }

  return { name, size, operations, compressedBytes };
}

/**
 * Parses the CrAU v2 header and DeltaArchiveManifest from a remote payload.bin.
 */
export async function parsePayloadManifest(
  url: string,
  fetchImpl: FetchLike = fetch
): Promise<PayloadManifest> {
  const { totalZipSize, payloadStart } = await findPayloadOffset(url, fetchImpl);
  const header = await fetchRange(url, payloadStart, payloadStart + 23, fetchImpl);

  const magic = String.fromCharCode(header[0], header[1], header[2], header[3]);
  if (magic !== 'CrAU') {
    throw new Error(`Invalid payload magic: ${magic} (expected CrAU)`);
  }

  const version = readUint64BE(header, 4);
  if (version !== 2) {
    throw new Error(`Unsupported payload version: ${version} (expected 2)`);
  }

  const manifestSize = readUint64BE(header, 12);
  const metaSigSize = readUint32BE(header, 20);
  if (manifestSize > 8 * 1024 * 1024) {
    throw new Error(`Manifest too large (${manifestSize} bytes)`);
  }

  const manifestBuf = await fetchRange(
    url,
    payloadStart + 24,
    payloadStart + 24 + manifestSize - 1,
    fetchImpl
  );

  const textDecoder = new TextDecoder();
  let blockSize = 4096;
  const partitions: PayloadPartition[] = [];

  for (const f of iterProtoFields(manifestBuf)) {
    if (f.field === 3 && typeof f.value === 'number') {
      blockSize = f.value;
    } else if (f.field === 13 && f.value instanceof Uint8Array) {
      partitions.push(parsePartitionUpdate(f.value, textDecoder));
    }
  }

  const dataStart = payloadStart + 24 + manifestSize + metaSigSize;

  return {
    url,
    totalZipSize,
    payloadStart,
    dataStart,
    blockSize,
    partitions,
  };
}

/**
 * Streams a single partition's decoded raw image bytes sequentially.
 */
export function streamPartition(
  url: string,
  dataStart: number,
  partition: PayloadPartition,
  blockSize: number,
  fetchImpl: FetchLike = fetch
): ReadableStream<Uint8Array> {
  let opIndex = 0;
  let emittedBytes = 0;
  const targetSize = partition.size;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (opIndex >= partition.operations.length || emittedBytes >= targetSize) {
        controller.close();
        return;
      }

      const op = partition.operations[opIndex++];
      const expectedOpBytes = op.dstExtents.reduce(
        (acc, ext) => acc + ext.numBlocks * blockSize,
        0
      );

      let chunk: Uint8Array;
      if (op.type === PayloadOpType.ZERO || op.type === PayloadOpType.DISCARD) {
        chunk = new Uint8Array(expectedOpBytes);
      } else {
        const rangeStart = dataStart + op.dataOffset;
        const rangeEnd = rangeStart + op.dataLength - 1;
        const raw = await fetchRange(url, rangeStart, rangeEnd, fetchImpl);

        if (op.type === PayloadOpType.REPLACE) {
          chunk = raw;
        } else if (op.type === PayloadOpType.REPLACE_BZ) {
          chunk = decompressBzip2(raw);
        } else if (op.type === PayloadOpType.REPLACE_XZ) {
          chunk = decompressXz(raw);
        } else {
          throw new Error(`Unsupported payload operation type: ${op.type}`);
        }
      }

      const remaining = targetSize - emittedBytes;
      const toEnqueue = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      emittedBytes += toEnqueue.length;
      controller.enqueue(toEnqueue);
    },
  });
}

/**
 * Extracts a partition into a Uint8Array, optionally gzip-compressing it via CompressionStream
 * so partitions > 48 MB fit well within Telegram's 50 MB Bot API limit and Worker memory.
 */
export async function extractPartitionBytes(
  manifest: PayloadManifest,
  partition: PayloadPartition,
  gzipCompress: boolean,
  fetchImpl: FetchLike = fetch
): Promise<Uint8Array> {
  if (partition.size > MAX_PARTITION_RAW_BYTES) {
    throw new Error(
      `Partition "${partition.name}" is ${(partition.size / 1024 / 1024).toFixed(2)} MB, exceeding the 128 MB Worker limit.`
    );
  }

  const rawStream = streamPartition(
    manifest.url,
    manifest.dataStart,
    partition,
    manifest.blockSize,
    fetchImpl
  );

  if (!gzipCompress) {
    const out = new Uint8Array(partition.size);
    const reader = rawStream.getReader();
    let offset = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        out.set(value, offset);
        offset += value.length;
      }
    }
    return offset === out.length ? out : out.subarray(0, offset);
  }

  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  const gzReader = cs.readable.getReader();
  const rawReader = rawStream.getReader();

  const gzChunks: Uint8Array[] = [];
  let gzTotal = 0;

  const drainPromise = (async () => {
    while (true) {
      const { done, value } = await gzReader.read();
      if (done) break;
      if (value && value.length > 0) {
        gzChunks.push(value);
        gzTotal += value.length;
      }
    }
  })();

  try {
    while (true) {
      const { done, value } = await rawReader.read();
      if (done) break;
      if (value && value.length > 0) {
        await writer.write(value);
      }
    }
    await writer.close();
  } catch (err) {
    await writer.abort(err).catch(() => {});
    throw err;
  }

  await drainPromise;

  const out = new Uint8Array(gzTotal);
  let offset = 0;
  for (const c of gzChunks) {
    out.set(c, offset);
    offset += c.length;
  }
  gzChunks.length = 0;
  return out;
}
