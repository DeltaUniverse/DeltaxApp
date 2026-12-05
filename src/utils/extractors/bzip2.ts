/**
 * Copyright (c) 2026 Deltax App
 * Licensed under the MIT License.
 * See LICENSE in the project root for license information.
 */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let j = 0; j < 8; j++) {
      c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateBzip2Crc(crc: number, byte: number): number {
  return ((crc << 8) ^ CRC32_TABLE[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
}

class BitReader {
  private pos = 0;
  private bitBuf = 0;
  private bitCount = 0;
  private readonly data: Uint8Array;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  readBits(n: number): number {
    while (this.bitCount < n) {
      if (this.pos >= this.data.length) {
        throw new Error('Unexpected end of bzip2 stream');
      }
      this.bitBuf = (this.bitBuf << 8) | this.data[this.pos++];
      this.bitCount += 8;
    }
    const shift = this.bitCount - n;
    const val = (this.bitBuf >>> shift) & ((1 << n) - 1);
    this.bitCount = shift;
    this.bitBuf &= (1 << shift) - 1;
    return val;
  }

  readUint32(): number {
    const hi = this.readBits(16);
    const lo = this.readBits(16);
    return ((hi << 16) | lo) >>> 0;
  }
}

interface HuffmanTable {
  minLen: number;
  maxLen: number;
  limit: Int32Array;
  base: Int32Array;
  perm: Uint16Array;
}

function buildHuffmanTable(lengths: Uint8Array, alphaSize: number): HuffmanTable {
  let minLen = 32;
  let maxLen = 0;
  for (let i = 0; i < alphaSize; i++) {
    if (lengths[i] > maxLen) maxLen = lengths[i];
    if (lengths[i] < minLen) minLen = lengths[i];
  }

  const limit = new Int32Array(24);
  const base = new Int32Array(24);
  const perm = new Uint16Array(alphaSize);

  let pp = 0;
  for (let i = minLen; i <= maxLen; i++) {
    for (let j = 0; j < alphaSize; j++) {
      if (lengths[j] === i) {
        perm[pp++] = j;
      }
    }
  }

  for (let i = 0; i < alphaSize; i++) {
    base[lengths[i] + 1]++;
  }
  for (let i = 1; i < 24; i++) {
    base[i] += base[i - 1];
  }
  for (let i = minLen; i <= maxLen; i++) {
    const vec = limit[i - 1] === 0 && i === minLen ? 0 : (limit[i - 1] + 1) << 1;
    const count = base[i + 1] - base[i];
    limit[i] = vec + count - 1;
  }

  // Recompute base as code offset
  const codeBase = new Int32Array(24);
  let code = 0;
  for (let i = minLen; i <= maxLen; i++) {
    codeBase[i] = code - base[i];
    code = (limit[i] + 1) << 1;
  }

  return { minLen, maxLen, limit, base: codeBase, perm };
}

function decodeSymbol(reader: BitReader, table: HuffmanTable): number {
  let zn = table.minLen;
  let zvec = reader.readBits(zn);
  while (zvec > table.limit[zn]) {
    zn++;
    if (zn > table.maxLen) {
      throw new Error('Invalid bzip2 Huffman code');
    }
    zvec = (zvec << 1) | reader.readBits(1);
  }
  return table.perm[zvec - table.base[zn]];
}

let sharedTt: Uint32Array | null = null;
let sharedOut: Uint8Array | null = null;

function getSharedTt(size: number): Uint32Array {
  if (!sharedTt || sharedTt.length < size) {
    sharedTt = new Uint32Array(size);
  }
  return sharedTt;
}

function getSharedOut(size: number): Uint8Array {
  if (!sharedOut || sharedOut.length < size) {
    sharedOut = new Uint8Array(size);
  }
  return sharedOut;
}

/**
 * Decompresses a standard BZh[1-9] bzip2 buffer into a raw Uint8Array.
 */
export function decompressBzip2(input: Uint8Array): Uint8Array {
  if (input.length < 4 || input[0] !== 0x42 || input[1] !== 0x5a || input[2] !== 0x68) {
    throw new Error('Invalid bzip2 header (expected BZh)');
  }
  const blockSizeLevel = input[3] - 0x30;
  if (blockSizeLevel < 1 || blockSizeLevel > 9) {
    throw new Error(`Invalid bzip2 block size level: ${blockSizeLevel}`);
  }

  const reader = new BitReader(input.subarray(4));
  const maxBlockBytes = blockSizeLevel * 100000;
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  let streamCrc = 0;

  while (true) {
    const magicHi = reader.readBits(24);
    const magicLo = reader.readBits(24);

    // End of stream: 0x177245385090
    if (magicHi === 0x177245 && magicLo === 0x385090) {
      const storedStreamCrc = reader.readUint32();
      if (storedStreamCrc !== streamCrc) {
        throw new Error('bzip2 stream CRC mismatch');
      }
      break;
    }

    // Block header: 0x314159265359
    if (magicHi !== 0x314159 || magicLo !== 0x265359) {
      throw new Error('Invalid bzip2 block magic');
    }

    const expectedBlockCrc = reader.readUint32();
    const randomized = reader.readBits(1);
    if (randomized !== 0) {
      throw new Error('Randomized bzip2 blocks are not supported');
    }

    const origPtr = reader.readBits(24);

    // Symbol map (16x16 bitmap)
    const inUse16 = reader.readBits(16);
    const seqToUnseq = new Uint8Array(256);
    let nInUse = 0;
    for (let i = 0; i < 16; i++) {
      if ((inUse16 & (1 << (15 - i))) !== 0) {
        const subMap = reader.readBits(16);
        for (let j = 0; j < 16; j++) {
          if ((subMap & (1 << (15 - j))) !== 0) {
            seqToUnseq[nInUse++] = i * 16 + j;
          }
        }
      }
    }
    if (nInUse === 0) {
      throw new Error('Empty bzip2 symbol map');
    }

    const alphaSize = nInUse + 2;
    const nGroups = reader.readBits(3);
    const nSelectors = reader.readBits(15);

    const selectorsMtf = new Uint8Array(nSelectors);
    for (let i = 0; i < nSelectors; i++) {
      let j = 0;
      while (reader.readBits(1) === 1) {
        j++;
        if (j >= nGroups) throw new Error('Invalid bzip2 selector');
      }
      selectorsMtf[i] = j;
    }

    // Undo MTF on selectors
    const pos = new Uint8Array(nGroups);
    for (let i = 0; i < nGroups; i++) pos[i] = i;
    const selectors = new Uint8Array(nSelectors);
    for (let i = 0; i < nSelectors; i++) {
      const v = selectorsMtf[i];
      const tmp = pos[v];
      for (let j = v; j > 0; j--) pos[j] = pos[j - 1];
      pos[0] = tmp;
      selectors[i] = tmp;
    }

    // Read Huffman code lengths per group
    const tables: HuffmanTable[] = [];
    for (let g = 0; g < nGroups; g++) {
      const lengths = new Uint8Array(alphaSize);
      let curr = reader.readBits(5);
      for (let i = 0; i < alphaSize; i++) {
        while (reader.readBits(1) === 1) {
          curr += reader.readBits(1) === 0 ? 1 : -1;
        }
        lengths[i] = curr;
      }
      tables.push(buildHuffmanTable(lengths, alphaSize));
    }

    // Decode MTF + RLE2 into BWT buffer
    const mtfOrder = new Uint8Array(256);
    for (let i = 0; i < nInUse; i++) mtfOrder[i] = seqToUnseq[i];

    const tt = getSharedTt(maxBlockBytes);
    const unzftab = new Int32Array(256);
    let nblock = 0;

    const eob = nInUse + 1;
    let groupPos = 50;
    let groupNo = -1;
    let currentTable = tables[0];

    const nextSym = (): number => {
      if (groupPos === 50) {
        groupNo++;
        if (groupNo >= nSelectors) throw new Error('bzip2 selector overflow');
        currentTable = tables[selectors[groupNo]];
        groupPos = 0;
      }
      groupPos++;
      return decodeSymbol(reader, currentTable);
    };

    let sym = nextSym();
    while (sym !== eob) {
      if (sym === 0 || sym === 1) {
        let runLen = 0;
        let power = 1;
        while (sym === 0 || sym === 1) {
          runLen += (sym + 1) * power;
          power <<= 1;
          sym = nextSym();
        }
        const uc = mtfOrder[0];
        unzftab[uc] += runLen;
        while (runLen-- > 0) {
          tt[nblock++] = uc;
        }
      } else {
        const idx = sym - 1;
        const uc = mtfOrder[idx];
        for (let j = idx; j > 0; j--) {
          mtfOrder[j] = mtfOrder[j - 1];
        }
        mtfOrder[0] = uc;
        unzftab[uc]++;
        tt[nblock++] = uc;
        sym = nextSym();
      }
    }

    // Cumulative frequency table for inverse BWT
    const cftab = new Int32Array(257);
    for (let i = 1; i <= 256; i++) {
      cftab[i] = cftab[i - 1] + unzftab[i - 1];
    }

    for (let i = 0; i < nblock; i++) {
      const uc = tt[i] & 0xff;
      tt[cftab[uc]++] |= i << 8;
    }

    // Inverse BWT + RLE1
    if (origPtr >= nblock) {
      throw new Error('Invalid bzip2 origPtr');
    }

    const outBuf = getSharedOut(maxBlockBytes);
    let outLen = 0;
    let tPos = tt[origPtr] >>> 8;
    let blockCrc = 0xffffffff;

    let stateOutLen = 0;
    let stateOutCh = -1;
    let count = 0;

    const emitByte = (b: number): void => {
      outBuf[outLen++] = b;
      blockCrc = updateBzip2Crc(blockCrc, b);
    };

    for (let i = 0; i < nblock; i++) {
      const b = tt[tPos] & 0xff;
      tPos = tt[tPos] >>> 8;

      if (stateOutLen === 4) {
        for (let r = 0; r < b; r++) emitByte(stateOutCh);
        stateOutLen = 0;
        stateOutCh = -1;
      } else if (b === stateOutCh) {
        emitByte(b);
        stateOutLen++;
      } else {
        emitByte(b);
        stateOutCh = b;
        stateOutLen = 1;
      }
      count++;
    }
    void count;

    blockCrc = (blockCrc ^ 0xffffffff) >>> 0;
    if (blockCrc !== expectedBlockCrc) {
      throw new Error('bzip2 block CRC mismatch');
    }

    streamCrc = (((streamCrc << 1) | (streamCrc >>> 31)) ^ blockCrc) >>> 0;
    const blockSlice = outBuf.slice(0, outLen);
    chunks.push(blockSlice);
    totalLength += outLen;
  }

  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}
