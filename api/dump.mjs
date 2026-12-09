// src/utils/escape_html.ts
function escapeHtml(value) {
  if (value === null || value === void 0) return "";
  const str = typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" ? value.toString() : typeof value.toString === "function" && value.toString !== Object.prototype.toString ? value.toString() : JSON.stringify(value);
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// src/utils/dump_caption.ts
function formatPartitionSize(bytes) {
  const mebibytes = Number((bytes / (1024 * 1024)).toFixed(2));
  return `${mebibytes} MiB`;
}
function renderDumpCaption(fileName, archiveName, partition, compressedSize) {
  const size = formatPartitionSize(partition.size);
  const sizeLine = compressedSize === void 0 ? size : `${size} \u2192 ${formatPartitionSize(compressedSize)} (gzip)`;
  return `<b>${escapeHtml(fileName)}</b>

Partition: <code>${escapeHtml(partition.name)}</code>
Size: <code>${escapeHtml(sizeLine)}</code>
Archive: <code>${escapeHtml(archiveName)}</code>`;
}

// src/utils/extractors/bzip2.ts
var CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let j = 0; j < 8; j++) {
      c = c & 2147483648 ? c << 1 ^ 79764919 : c << 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();
function updateBzip2Crc(crc, byte) {
  return (crc << 8 ^ CRC32_TABLE[(crc >>> 24 ^ byte) & 255]) >>> 0;
}
var BitReader = class {
  pos = 0;
  bitBuf = 0;
  bitCount = 0;
  data;
  constructor(data) {
    this.data = data;
  }
  readBits(n) {
    while (this.bitCount < n) {
      if (this.pos >= this.data.length) {
        throw new Error("Unexpected end of bzip2 stream");
      }
      this.bitBuf = this.bitBuf << 8 | this.data[this.pos++];
      this.bitCount += 8;
    }
    const shift = this.bitCount - n;
    const val = this.bitBuf >>> shift & (1 << n) - 1;
    this.bitCount = shift;
    this.bitBuf &= (1 << shift) - 1;
    return val;
  }
  readUint32() {
    const hi = this.readBits(16);
    const lo = this.readBits(16);
    return (hi << 16 | lo) >>> 0;
  }
};
function buildHuffmanTable(lengths, alphaSize) {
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
    const vec = limit[i - 1] === 0 && i === minLen ? 0 : limit[i - 1] + 1 << 1;
    const count = base[i + 1] - base[i];
    limit[i] = vec + count - 1;
  }
  const codeBase = new Int32Array(24);
  let code = 0;
  for (let i = minLen; i <= maxLen; i++) {
    codeBase[i] = code - base[i];
    code = limit[i] + 1 << 1;
  }
  return { minLen, maxLen, limit, base: codeBase, perm };
}
function decodeSymbol(reader, table) {
  let zn = table.minLen;
  let zvec = reader.readBits(zn);
  while (zvec > table.limit[zn]) {
    zn++;
    if (zn > table.maxLen) {
      throw new Error("Invalid bzip2 Huffman code");
    }
    zvec = zvec << 1 | reader.readBits(1);
  }
  return table.perm[zvec - table.base[zn]];
}
var sharedTt = null;
var sharedOut = null;
function getSharedTt(size) {
  if (!sharedTt || sharedTt.length < size) {
    sharedTt = new Uint32Array(size);
  }
  return sharedTt;
}
function getSharedOut(size) {
  if (!sharedOut || sharedOut.length < size) {
    sharedOut = new Uint8Array(size);
  }
  return sharedOut;
}
function decompressBzip2(input) {
  if (input.length < 4 || input[0] !== 66 || input[1] !== 90 || input[2] !== 104) {
    throw new Error("Invalid bzip2 header (expected BZh)");
  }
  const blockSizeLevel = input[3] - 48;
  if (blockSizeLevel < 1 || blockSizeLevel > 9) {
    throw new Error(`Invalid bzip2 block size level: ${blockSizeLevel}`);
  }
  const reader = new BitReader(input.subarray(4));
  const maxBlockBytes = blockSizeLevel * 1e5;
  const chunks = [];
  let totalLength = 0;
  let streamCrc = 0;
  while (true) {
    const magicHi = reader.readBits(24);
    const magicLo = reader.readBits(24);
    if (magicHi === 1536581 && magicLo === 3690640) {
      const storedStreamCrc = reader.readUint32();
      if (storedStreamCrc !== streamCrc) {
        throw new Error("bzip2 stream CRC mismatch");
      }
      break;
    }
    if (magicHi !== 3227993 || magicLo !== 2511705) {
      throw new Error("Invalid bzip2 block magic");
    }
    const expectedBlockCrc = reader.readUint32();
    const randomized = reader.readBits(1);
    if (randomized !== 0) {
      throw new Error("Randomized bzip2 blocks are not supported");
    }
    const origPtr = reader.readBits(24);
    const inUse16 = reader.readBits(16);
    const seqToUnseq = new Uint8Array(256);
    let nInUse = 0;
    for (let i = 0; i < 16; i++) {
      if ((inUse16 & 1 << 15 - i) !== 0) {
        const subMap = reader.readBits(16);
        for (let j = 0; j < 16; j++) {
          if ((subMap & 1 << 15 - j) !== 0) {
            seqToUnseq[nInUse++] = i * 16 + j;
          }
        }
      }
    }
    if (nInUse === 0) {
      throw new Error("Empty bzip2 symbol map");
    }
    const alphaSize = nInUse + 2;
    const nGroups = reader.readBits(3);
    const nSelectors = reader.readBits(15);
    const selectorsMtf = new Uint8Array(nSelectors);
    for (let i = 0; i < nSelectors; i++) {
      let j = 0;
      while (reader.readBits(1) === 1) {
        j++;
        if (j >= nGroups) throw new Error("Invalid bzip2 selector");
      }
      selectorsMtf[i] = j;
    }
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
    const tables = [];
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
    const mtfOrder = new Uint8Array(256);
    for (let i = 0; i < nInUse; i++) mtfOrder[i] = seqToUnseq[i];
    const tt = getSharedTt(maxBlockBytes);
    const unzftab = new Int32Array(256);
    let nblock = 0;
    const eob = nInUse + 1;
    let groupPos = 50;
    let groupNo = -1;
    let currentTable = tables[0];
    const nextSym = () => {
      if (groupPos === 50) {
        groupNo++;
        if (groupNo >= nSelectors) throw new Error("bzip2 selector overflow");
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
    const cftab = new Int32Array(257);
    for (let i = 1; i <= 256; i++) {
      cftab[i] = cftab[i - 1] + unzftab[i - 1];
    }
    for (let i = 0; i < nblock; i++) {
      const uc = tt[i] & 255;
      tt[cftab[uc]++] |= i << 8;
    }
    if (origPtr >= nblock) {
      throw new Error("Invalid bzip2 origPtr");
    }
    const outBuf = getSharedOut(maxBlockBytes);
    let outLen = 0;
    let tPos = tt[origPtr] >>> 8;
    let blockCrc = 4294967295;
    let stateOutLen = 0;
    let stateOutCh = -1;
    let count = 0;
    const emitByte = (b) => {
      outBuf[outLen++] = b;
      blockCrc = updateBzip2Crc(blockCrc, b);
    };
    for (let i = 0; i < nblock; i++) {
      const b = tt[tPos] & 255;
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
    blockCrc = (blockCrc ^ 4294967295) >>> 0;
    if (blockCrc !== expectedBlockCrc) {
      throw new Error("bzip2 block CRC mismatch");
    }
    streamCrc = ((streamCrc << 1 | streamCrc >>> 31) ^ blockCrc) >>> 0;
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

// src/utils/extractors/xz.ts
var XZ_MAGIC = [253, 55, 122, 88, 90, 0];
var CHECK_SIZE_MAP = {
  0: 0,
  // None
  1: 4,
  // CRC32
  4: 8,
  // CRC64
  10: 32
  // SHA-256
};
var K_NUM_POS_STATES_MAX = 16;
var K_NUM_STATES = 12;
var K_LEN_NUM_LOW_BITS = 3;
var K_LEN_NUM_MID_BITS = 3;
var K_LEN_NUM_HIGH_BITS = 8;
var K_LEN_NUM_LOW_SYMBOLS = 1 << K_LEN_NUM_LOW_BITS;
var K_LEN_NUM_MID_SYMBOLS = 1 << K_LEN_NUM_MID_BITS;
var K_LEN_NUM_HIGH_SYMBOLS = 1 << K_LEN_NUM_HIGH_BITS;
var K_NUM_LEN_TO_POS_STATES = 4;
var K_MATCH_MIN_LEN = 2;
var K_NUM_ALIGN_BITS = 4;
var K_ALIGN_TABLE_SIZE = 1 << K_NUM_ALIGN_BITS;
var K_START_POS_MODEL_INDEX = 4;
var K_END_POS_MODEL_INDEX = 14;
var K_NUM_FULL_DISTANCES = 1 << (K_END_POS_MODEL_INDEX >> 1);
var K_NUM_BIT_MODEL_TOTAL_BITS = 11;
var K_BIT_MODEL_TOTAL = 1 << K_NUM_BIT_MODEL_TOTAL_BITS;
var K_NUM_MOVE_BITS = 5;
var K_TOP_VALUE = 1 << 24;
function initProbs(probs) {
  probs.fill(K_BIT_MODEL_TOTAL >>> 1);
}
var RangeDecoder = class {
  pos = 0;
  range = 4294967295;
  code = 0;
  buf;
  constructor(buf) {
    this.buf = buf;
  }
  init() {
    if (this.pos + 5 > this.buf.length) {
      throw new Error("Truncated LZMA range coder header");
    }
    if (this.buf[this.pos] !== 0) {
      throw new Error("Invalid LZMA range coder leading byte");
    }
    this.pos++;
    this.code = (this.buf[this.pos] << 24 | this.buf[this.pos + 1] << 16 | this.buf[this.pos + 2] << 8 | this.buf[this.pos + 3]) >>> 0;
    this.pos += 4;
    this.range = 4294967295;
  }
  normalize() {
    if (this.range < K_TOP_VALUE) {
      this.range = this.range << 8 >>> 0;
      this.code = (this.code << 8 | (this.pos < this.buf.length ? this.buf[this.pos++] : 0)) >>> 0;
    }
  }
  decodeBit(probs, index) {
    const prob = probs[index];
    const bound = (this.range >>> K_NUM_BIT_MODEL_TOTAL_BITS) * prob;
    if (this.code < bound) {
      this.range = bound >>> 0;
      probs[index] = prob + (K_BIT_MODEL_TOTAL - prob >>> K_NUM_MOVE_BITS);
      this.normalize();
      return 0;
    }
    this.range = this.range - bound >>> 0;
    this.code = this.code - bound >>> 0;
    probs[index] = prob - (prob >>> K_NUM_MOVE_BITS);
    this.normalize();
    return 1;
  }
  decodeDirectBits(numBits) {
    let res = 0;
    for (let i = numBits; i > 0; i--) {
      this.range >>>= 1;
      const t = this.code - this.range >>> 31;
      this.code = this.code - (this.range & t - 1) >>> 0;
      res = res << 1 | 1 - t;
      this.normalize();
    }
    return res;
  }
  bitTreeDecode(probs, offset, numBits) {
    let m = 1;
    for (let i = 0; i < numBits; i++) {
      m = m << 1 | this.decodeBit(probs, offset + m);
    }
    return m - (1 << numBits);
  }
  reverseBitTreeDecode(probs, offset, numBits) {
    let m = 1;
    let symbol = 0;
    for (let i = 0; i < numBits; i++) {
      const bit = this.decodeBit(probs, offset + m);
      m = m << 1 | bit;
      symbol |= bit << i;
    }
    return symbol;
  }
};
var LenDecoder = class {
  choice = new Uint16Array(2);
  low = new Uint16Array(K_NUM_POS_STATES_MAX * K_LEN_NUM_LOW_SYMBOLS);
  mid = new Uint16Array(K_NUM_POS_STATES_MAX * K_LEN_NUM_MID_SYMBOLS);
  high = new Uint16Array(K_LEN_NUM_HIGH_SYMBOLS);
  reset() {
    initProbs(this.choice);
    initProbs(this.low);
    initProbs(this.mid);
    initProbs(this.high);
  }
  decode(rc, posState) {
    if (rc.decodeBit(this.choice, 0) === 0) {
      return rc.bitTreeDecode(this.low, posState * K_LEN_NUM_LOW_SYMBOLS, K_LEN_NUM_LOW_BITS);
    }
    if (rc.decodeBit(this.choice, 1) === 0) {
      return K_LEN_NUM_LOW_SYMBOLS + rc.bitTreeDecode(this.mid, posState * K_LEN_NUM_MID_SYMBOLS, K_LEN_NUM_MID_BITS);
    }
    return K_LEN_NUM_LOW_SYMBOLS + K_LEN_NUM_MID_SYMBOLS + rc.bitTreeDecode(this.high, 0, K_LEN_NUM_HIGH_BITS);
  }
};
var sharedXzDict = null;
var sharedXzOut = null;
function getSharedXzDict(size) {
  if (!sharedXzDict || sharedXzDict.length < size) {
    sharedXzDict = new Uint8Array(size);
  } else {
    sharedXzDict.fill(0, 0, size);
  }
  return sharedXzDict.subarray(0, size);
}
function getSharedXzOut(size) {
  if (!sharedXzOut || sharedXzOut.length < size) {
    sharedXzOut = new Uint8Array(size);
  }
  return sharedXzOut.subarray(0, size);
}
var Lzma2Decoder = class {
  dict;
  dictPos = 0;
  dictFull = false;
  lc = 3;
  lp = 0;
  pb = 2;
  state = 0;
  rep0 = 0;
  rep1 = 0;
  rep2 = 0;
  rep3 = 0;
  isMatch = new Uint16Array(K_NUM_STATES * K_NUM_POS_STATES_MAX);
  isRep = new Uint16Array(K_NUM_STATES);
  isRepG0 = new Uint16Array(K_NUM_STATES);
  isRepG1 = new Uint16Array(K_NUM_STATES);
  isRepG2 = new Uint16Array(K_NUM_STATES);
  isRep0Long = new Uint16Array(K_NUM_STATES * K_NUM_POS_STATES_MAX);
  posSlot = new Uint16Array(K_NUM_LEN_TO_POS_STATES * 64);
  posDecoders = new Uint16Array(K_NUM_FULL_DISTANCES - K_END_POS_MODEL_INDEX + 1);
  posAlign = new Uint16Array(K_ALIGN_TABLE_SIZE);
  lenDecoder = new LenDecoder();
  repLenDecoder = new LenDecoder();
  litProbs = new Uint16Array(768 << 3);
  constructor(dictSize) {
    this.dict = getSharedXzDict(Math.max(4096, dictSize));
    this.resetState();
  }
  resetState() {
    this.state = 0;
    this.rep0 = 0;
    this.rep1 = 0;
    this.rep2 = 0;
    this.rep3 = 0;
    initProbs(this.isMatch);
    initProbs(this.isRep);
    initProbs(this.isRepG0);
    initProbs(this.isRepG1);
    initProbs(this.isRepG2);
    initProbs(this.isRep0Long);
    initProbs(this.posSlot);
    initProbs(this.posDecoders);
    initProbs(this.posAlign);
    this.lenDecoder.reset();
    this.repLenDecoder.reset();
    initProbs(this.litProbs);
  }
  setProps(propByte) {
    if (propByte >= 225) {
      throw new Error(`Invalid LZMA2 properties byte: ${propByte}`);
    }
    const pb = Math.floor(propByte / 45);
    const rem = propByte - pb * 45;
    const lp = Math.floor(rem / 9);
    const lc = rem - lp * 9;
    if (lc + lp > 4) {
      throw new Error(`Invalid LZMA lc+lp: ${lc}+${lp}`);
    }
    this.lc = lc;
    this.lp = lp;
    this.pb = pb;
    const litSize = 768 << lc + lp;
    if (this.litProbs.length !== litSize) {
      this.litProbs = new Uint16Array(litSize);
    }
    initProbs(this.litProbs);
  }
  getDictByte(dist) {
    const idx = this.dictPos - dist - 1;
    return this.dict[idx >= 0 ? idx : idx + this.dict.length];
  }
  putByte(b, out, outPos) {
    this.dict[this.dictPos++] = b;
    if (this.dictPos === this.dict.length) {
      this.dictPos = 0;
      this.dictFull = true;
    }
    out[outPos] = b;
    return outPos + 1;
  }
  decodeLiteral(rc, totalOut, prevByte) {
    const litState = (totalOut & (1 << this.lp) - 1) << this.lc | prevByte >>> 8 - this.lc;
    const base = litState * 768;
    let symbol = 1;
    if (this.state >= 7) {
      let matchByte = this.getDictByte(this.rep0);
      do {
        const matchBit = matchByte >>> 7 & 1;
        matchByte = matchByte << 1 & 255;
        const bit = rc.decodeBit(this.litProbs, base + (1 + matchBit << 8) + symbol);
        symbol = symbol << 1 | bit;
        if (matchBit !== bit) {
          break;
        }
      } while (symbol < 256);
    }
    while (symbol < 256) {
      symbol = symbol << 1 | rc.decodeBit(this.litProbs, base + symbol);
    }
    return symbol & 255;
  }
  decodeDistance(rc, len) {
    const lenState = Math.min(len - K_MATCH_MIN_LEN, K_NUM_LEN_TO_POS_STATES - 1);
    const slot = rc.bitTreeDecode(this.posSlot, lenState * 64, 6);
    if (slot < K_START_POS_MODEL_INDEX) {
      return slot;
    }
    const numDirectBits = (slot >> 1) - 1;
    let dist = (2 | slot & 1) << numDirectBits;
    if (slot < K_END_POS_MODEL_INDEX) {
      dist += rc.reverseBitTreeDecode(this.posDecoders, dist - slot, numDirectBits);
    } else {
      dist += rc.decodeDirectBits(numDirectBits - K_NUM_ALIGN_BITS) << K_NUM_ALIGN_BITS;
      dist += rc.reverseBitTreeDecode(this.posAlign, 0, K_NUM_ALIGN_BITS);
    }
    return dist >>> 0;
  }
  decodeBlock(input, startOffset) {
    let pos = startOffset;
    const chunks = [];
    let totalLen = 0;
    while (pos < input.length) {
      const ctrl = input[pos++];
      if (ctrl === 0) {
        break;
      }
      if (ctrl === 1 || ctrl === 2) {
        if (ctrl === 1) {
          this.dictPos = 0;
          this.dictFull = false;
        }
        const uncompSize2 = (input[pos] << 8 | input[pos + 1]) + 1;
        pos += 2;
        const slice = input.subarray(pos, pos + uncompSize2);
        pos += uncompSize2;
        for (let i = 0; i < slice.length; i++) {
          this.dict[this.dictPos++] = slice[i];
          if (this.dictPos === this.dict.length) {
            this.dictPos = 0;
            this.dictFull = true;
          }
        }
        chunks.push(slice);
        totalLen += slice.length;
        continue;
      }
      if ((ctrl & 128) === 0) {
        throw new Error(`Invalid LZMA2 chunk control byte: 0x${ctrl.toString(16)}`);
      }
      const resetMode = ctrl >> 5 & 3;
      const uncompSize = ((ctrl & 31) << 16 | input[pos] << 8 | input[pos + 1]) + 1;
      const compSize = (input[pos + 2] << 8 | input[pos + 3]) + 1;
      pos += 4;
      if (resetMode >= 2) {
        const propByte = input[pos++];
        if (resetMode === 3) {
          this.dictPos = 0;
          this.dictFull = false;
        }
        this.resetState();
        this.setProps(propByte);
      } else if (resetMode === 1) {
        this.resetState();
      }
      const rc = new RangeDecoder(input.subarray(pos, pos + compSize));
      pos += compSize;
      rc.init();
      const out = chunks.length === 0 ? getSharedXzOut(uncompSize) : new Uint8Array(uncompSize);
      let outPos = 0;
      const posMask = (1 << this.pb) - 1;
      while (outPos < uncompSize) {
        const totalOut = totalLen + outPos;
        const posState = totalOut & posMask;
        if (rc.decodeBit(this.isMatch, (this.state << 4) + posState) === 0) {
          const prevByte = totalOut === 0 && !this.dictFull ? 0 : this.getDictByte(0);
          const b = this.decodeLiteral(rc, totalOut, prevByte);
          outPos = this.putByte(b, out, outPos);
          this.state = this.state < 4 ? 0 : this.state < 10 ? this.state - 3 : this.state - 6;
        } else {
          let len;
          if (rc.decodeBit(this.isRep, this.state) === 1) {
            if (rc.decodeBit(this.isRepG0, this.state) === 0) {
              if (rc.decodeBit(this.isRep0Long, (this.state << 4) + posState) === 0) {
                this.state = this.state < 7 ? 9 : 11;
                outPos = this.putByte(this.getDictByte(this.rep0), out, outPos);
                continue;
              }
            } else {
              let dist;
              if (rc.decodeBit(this.isRepG1, this.state) === 0) {
                dist = this.rep1;
              } else {
                if (rc.decodeBit(this.isRepG2, this.state) === 0) {
                  dist = this.rep2;
                } else {
                  dist = this.rep3;
                  this.rep3 = this.rep2;
                }
                this.rep2 = this.rep1;
              }
              this.rep1 = this.rep0;
              this.rep0 = dist;
            }
            len = K_MATCH_MIN_LEN + this.repLenDecoder.decode(rc, posState);
            this.state = this.state < 7 ? 8 : 11;
          } else {
            this.rep3 = this.rep2;
            this.rep2 = this.rep1;
            this.rep1 = this.rep0;
            len = K_MATCH_MIN_LEN + this.lenDecoder.decode(rc, posState);
            this.state = this.state < 7 ? 7 : 10;
            this.rep0 = this.decodeDistance(rc, len);
            if (this.rep0 === 4294967295) {
              break;
            }
          }
          for (let i = 0; i < len && outPos < uncompSize; i++) {
            outPos = this.putByte(this.getDictByte(this.rep0), out, outPos);
          }
        }
      }
      chunks.push(out);
      totalLen += out.length;
    }
    if (chunks.length === 1) {
      return { output: chunks[0].slice(), bytesRead: pos - startOffset };
    }
    const result = new Uint8Array(totalLen);
    let off = 0;
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      result.set(c, off);
      off += c.length;
    }
    return { output: result, bytesRead: pos - startOffset };
  }
};
function readXzVarint(buf, pos) {
  let val = 0;
  let shift = 0;
  let i = pos;
  while (i < buf.length) {
    const b = buf[i++];
    val += (b & 127) * 2 ** shift;
    if ((b & 128) === 0) {
      return [val, i];
    }
    shift += 7;
  }
  throw new Error("Truncated XZ varint");
}
function decodeLzma2DictSize(propByte) {
  const bits = propByte & 63;
  if (bits > 40) throw new Error(`Invalid LZMA2 dict prop: ${bits}`);
  if (bits === 40) return 4294967295;
  return (2 | bits & 1) << Math.floor(bits / 2) + 11;
}
function decompressXz(input) {
  if (input.length < 24) {
    throw new Error("Invalid XZ stream (too short)");
  }
  for (let i = 0; i < XZ_MAGIC.length; i++) {
    if (input[i] !== XZ_MAGIC[i]) {
      throw new Error("Invalid XZ magic bytes");
    }
  }
  const checkType = input[7] & 15;
  const checkSize = CHECK_SIZE_MAP[checkType];
  if (checkSize === void 0) {
    throw new Error(`Unsupported XZ check type: 0x${checkType.toString(16)}`);
  }
  let pos = 12;
  const blocks = [];
  let totalLength = 0;
  while (pos < input.length) {
    const headerSizeByte = input[pos];
    if (headerSizeByte === 0) {
      break;
    }
    const blockHeaderSize = (headerSizeByte + 1) * 4;
    const blockHeaderEnd = pos + blockHeaderSize;
    const blockFlags = input[pos + 1];
    const numFilters = (blockFlags & 3) + 1;
    let hPos = pos + 2;
    if ((blockFlags & 64) !== 0) {
      [, hPos] = readXzVarint(input, hPos);
    }
    if ((blockFlags & 128) !== 0) {
      [, hPos] = readXzVarint(input, hPos);
    }
    let dictSize = 8 * 1024 * 1024;
    for (let f = 0; f < numFilters; f++) {
      let filterId;
      let propsLen;
      [filterId, hPos] = readXzVarint(input, hPos);
      [propsLen, hPos] = readXzVarint(input, hPos);
      if (filterId === 33) {
        if (propsLen !== 1) throw new Error(`Invalid LZMA2 filter props length: ${propsLen}`);
        dictSize = decodeLzma2DictSize(input[hPos]);
      } else {
        throw new Error(`Unsupported XZ filter ID: 0x${filterId.toString(16)}`);
      }
      hPos += propsLen;
    }
    pos = blockHeaderEnd;
    const decoder = new Lzma2Decoder(dictSize);
    const { output, bytesRead } = decoder.decodeBlock(input, pos);
    pos += bytesRead;
    const pad = (4 - bytesRead % 4) % 4;
    pos += pad + checkSize;
    blocks.push(output);
    totalLength += output.length;
  }
  const out = new Uint8Array(totalLength);
  let off = 0;
  for (const b of blocks) {
    out.set(b, off);
    off += b.length;
  }
  return out;
}

// src/utils/extractors/payload.ts
var MAX_PARTITION_RAW_BYTES = 128 * 1024 * 1024;
var TELEGRAM_RAW_LIMIT_BYTES = 48 * 1024 * 1024;
var PayloadOpType = {
  REPLACE: 0,
  REPLACE_BZ: 1,
  MOVE: 2,
  BSDIFF: 3,
  SOURCE_COPY: 4,
  SOURCE_BSDIFF: 5,
  REPLACE_XZ: 8,
  ZERO: 10,
  DISCARD: 11,
  ZSTD: 17
};
var rangeBypassedHosts = /* @__PURE__ */ new Set();
async function socketFetchRange(url, start, end, redirectsLeft = 3) {
  const { connect } = await import("cloudflare:sockets");
  const parsed = new URL(url);
  const isHttps = parsed.protocol === "https:";
  const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
  const expectedLen = end - start + 1;
  const socket = connect(
    { hostname: parsed.hostname, port },
    { secureTransport: isHttps ? "on" : "off", allowHalfOpen: false }
  );
  try {
    const writer = socket.writable.getWriter();
    const reqText = `GET ${parsed.pathname}${parsed.search} HTTP/1.1\r
Host: ${parsed.host}\r
Range: bytes=${start}-${end}\r
User-Agent: curl/8.5.0\r
Accept-Encoding: identity\r
Connection: close\r
\r
`;
    await writer.write(new TextEncoder().encode(reqText));
    writer.releaseLock();
    const reader = socket.readable.getReader();
    const headerChunks = [];
    let headerTotal = 0;
    let headerEndIdx = -1;
    let combinedHeader = null;
    while (headerEndIdx === -1) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      headerChunks.push(value);
      headerTotal += value.length;
      if (headerTotal > 64 * 1024) {
        throw new Error("HTTP response headers exceeded 64 KB");
      }
      const buf = new Uint8Array(headerTotal);
      let off = 0;
      for (const c of headerChunks) {
        buf.set(c, off);
        off += c.length;
      }
      for (let i = 0; i <= buf.length - 4; i++) {
        if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
          headerEndIdx = i;
          combinedHeader = buf;
          break;
        }
      }
    }
    if (headerEndIdx === -1 || !combinedHeader) {
      throw new Error("Malformed HTTP response from upstream socket");
    }
    const headerStr = new TextDecoder().decode(combinedHeader.subarray(0, headerEndIdx));
    const lines = headerStr.split("\r\n");
    const statusMatch = lines[0]?.match(/^HTTP\/\d\.\d\s+(\d+)/);
    const status = statusMatch ? Number(statusMatch[1]) : 0;
    let locationHeader = "";
    let contentLength = 0;
    for (let i = 1; i < lines.length; i++) {
      const colon = lines[i].indexOf(":");
      if (colon === -1) continue;
      const k = lines[i].slice(0, colon).trim().toLowerCase();
      const v = lines[i].slice(colon + 1).trim();
      if (k === "location") locationHeader = v;
      else if (k === "content-length") contentLength = Number(v) || 0;
    }
    if ((status === 301 || status === 302 || status === 307 || status === 308) && locationHeader) {
      if (redirectsLeft <= 0) throw new Error("Too many HTTP redirects");
      const nextUrl = new URL(locationHeader, url).href;
      await socket.close().catch(() => {
      });
      return socketFetchRange(nextUrl, start, end, redirectsLeft - 1);
    }
    if (status !== 206 && !(status === 200 && contentLength === expectedLen)) {
      throw new Error(`Socket Range request failed (HTTP ${status}) for bytes=${start}-${end}`);
    }
    const out = new Uint8Array(expectedLen);
    const initialBody = combinedHeader.subarray(headerEndIdx + 4);
    let bodyOffset = Math.min(initialBody.length, expectedLen);
    out.set(initialBody.subarray(0, bodyOffset), 0);
    while (bodyOffset < expectedLen) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      const take = Math.min(value.length, expectedLen - bodyOffset);
      out.set(value.subarray(0, take), bodyOffset);
      bodyOffset += take;
    }
    return bodyOffset === expectedLen ? out : out.subarray(0, bodyOffset);
  } finally {
    await socket.close().catch(() => {
    });
  }
}
async function fetchRange(url, start, end, fetchImpl = fetch) {
  const expectedLen = end - start + 1;
  const host = new URL(url).host;
  if (fetchImpl === fetch && rangeBypassedHosts.has(host)) {
    return socketFetchRange(url, start, end);
  }
  const res = await fetchImpl(url, {
    headers: {
      Range: `bytes=${start}-${end}`,
      "Accept-Encoding": "identity",
      "User-Agent": "curl/8.5.0"
    },
    cf: { cacheTtl: 0 }
  });
  if (res.status !== 206 && res.status !== 200) {
    await res.body?.cancel().catch(() => {
    });
    throw new Error(`HTTP Range request failed (${res.status}) for bytes=${start}-${end}`);
  }
  const contentLength = Number(res.headers.get("content-length") || "0");
  if (res.status === 200 && (contentLength === 0 || contentLength > 16 * 1024 * 1024)) {
    await res.body?.cancel().catch(() => {
    });
    if (fetchImpl === fetch) {
      rangeBypassedHosts.add(host);
      return socketFetchRange(url, start, end);
    }
    throw new Error(
      `Upstream ignored Range header (HTTP 200, content-length=${contentLength}) for bytes=${start}-${end}`
    );
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (res.status === 200 && buf.length > expectedLen) {
    return buf.subarray(start, end + 1);
  }
  return buf;
}
function streamPartition(url, dataStart, partition, blockSize, fetchImpl = fetch) {
  let opIndex = 0;
  let emittedBytes = 0;
  const targetSize = partition.size;
  return new ReadableStream({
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
      let chunk;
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
    }
  });
}
async function extractPartitionBytes(manifest, partition, gzipCompress, fetchImpl = fetch) {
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
    const out2 = new Uint8Array(partition.size);
    const reader = rawStream.getReader();
    let offset2 = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        out2.set(value, offset2);
        offset2 += value.length;
      }
    }
    return offset2 === out2.length ? out2 : out2.subarray(0, offset2);
  }
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const gzReader = cs.readable.getReader();
  const rawReader = rawStream.getReader();
  const gzChunks = [];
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
    await writer.abort(err).catch(() => {
    });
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

// src/vercel/dump.ts
function getNodeEnv() {
  const g = globalThis;
  return g.process?.env || {};
}
function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}
async function POST(request) {
  const env = getNodeEnv();
  const expectedSecret = env.DUMP_API_SECRET;
  const providedSecret = request.headers.get("x-dump-secret");
  if (!expectedSecret || providedSecret !== expectedSecret) {
    return jsonResponse(401, { ok: false, error: "Unauthorized" });
  }
  const botToken = env.BOT_TOKEN;
  if (!botToken) {
    return jsonResponse(500, { ok: false, error: "BOT_TOKEN is not configured on Vercel" });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { ok: false, error: "Invalid JSON body" });
  }
  const { url, dataStart, blockSize, partition, chatId, replyToMessageId } = body;
  if (!url || !partition?.name || !chatId) {
    return jsonResponse(400, { ok: false, error: "Missing required fields" });
  }
  if (partition.size > MAX_PARTITION_RAW_BYTES) {
    return jsonResponse(413, {
      ok: false,
      error: `Partition "${partition.name}" exceeds the 128 MiB extraction limit`
    });
  }
  try {
    const manifest = {
      url,
      totalZipSize: 0,
      payloadStart: 0,
      dataStart,
      blockSize,
      partitions: [partition]
    };
    const useGzip = partition.size > TELEGRAM_RAW_LIMIT_BYTES;
    const fileName = useGzip ? `${partition.name}.img.gz` : `${partition.name}.img`;
    const bytes = await extractPartitionBytes(manifest, partition, useGzip);
    const archiveName = url.split("/").pop()?.split("?")[0] || "ota.zip";
    const caption = renderDumpCaption(
      fileName,
      archiveName,
      partition,
      useGzip ? bytes.length : void 0
    );
    const form = new FormData();
    form.append("chat_id", String(chatId));
    form.append("caption", caption);
    form.append("parse_mode", "HTML");
    if (replyToMessageId) {
      form.append("reply_parameters", JSON.stringify({ message_id: replyToMessageId }));
    }
    form.append("document", new Blob([bytes], { type: "application/octet-stream" }), fileName);
    const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
      method: "POST",
      body: form
    });
    const tgJson = await tgRes.json();
    if (!tgRes.ok || !tgJson.ok) {
      throw new Error(tgJson.description || `Telegram sendDocument failed (${tgRes.status})`);
    }
    return jsonResponse(200, {
      ok: true,
      fileName,
      bytes: bytes.length,
      fileId: tgJson.result?.document?.file_id,
      messageId: tgJson.result?.message_id,
      caption
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return jsonResponse(500, { ok: false, error: msg });
  }
}
export {
  POST
};
