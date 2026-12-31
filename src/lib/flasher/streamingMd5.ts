// SPDX-License-Identifier: Apache-2.0

const BLOCK_BYTES = 64;
const PAD_LIMIT_BYTES = 56;
const WORDS_PER_BLOCK = 16;
const STATE_WORDS = 4;
const BYTES_PER_WORD = 4;
const MD5_STEPS = 64;
const ROUND_INDEX_SHIFT = 4;
const ROUND_1_END = 16;
const ROUND_2_END = 32;
const ROUND_3_END = 48;
const PAD_MARKER = 0x80;
const UINT32_RANGE = 0x100000000;
const BYTES_PER_UINT32_BITS = 0x20000000;
const BYTE_MASK = 0xff;
const BITS_PER_BYTE = 8;
const BITS_PER_WORD = 32;
const HEX_RADIX = 16;
const HEX_BYTE_WIDTH = 2;
const WORD_INDEX_MASK = WORDS_PER_BLOCK - 1;
const SHIFT_INDEX_MASK = STATE_WORDS - 1;
const MD5_SHIFTS = [
  [7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21],
] as const;

function buildMd5Constants(): Uint32Array {
  const table = new Uint32Array(MD5_STEPS);
  for (let i = 0; i < MD5_STEPS; i += 1) {
    table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * UINT32_RANGE) >>> 0;
  }
  return table;
}

const MD5_K = buildMd5Constants();

export class StreamingMd5 {
  private readonly state = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
  private readonly block = new Uint8Array(BLOCK_BYTES);
  private readonly words = new Uint32Array(WORDS_PER_BLOCK);
  private buffered = 0;
  private totalBytes = 0;
  private finalizedDigest: string | null = null;

  update(chunk: Uint8Array): void {
    if (this.finalizedDigest !== null) {
      throw new Error("StreamingMd5 has already been finalized");
    }

    let offset = 0;
    const len = chunk.byteLength;
    this.totalBytes += len;

    if (this.buffered > 0) {
      const take = Math.min(BLOCK_BYTES - this.buffered, len);
      this.block.set(chunk.subarray(0, take), this.buffered);
      this.buffered += take;
      offset = take;
      if (this.buffered === BLOCK_BYTES) {
        this.processBlock(this.block, 0);
        this.buffered = 0;
      }
    }

    while (offset + BLOCK_BYTES <= len) {
      this.processBlock(chunk, offset);
      offset += BLOCK_BYTES;
    }

    if (offset < len) {
      this.block.set(chunk.subarray(offset), this.buffered);
      this.buffered += len - offset;
    }
  }

  digestHex(): string {
    if (this.finalizedDigest !== null) {
      return this.finalizedDigest;
    }

    this.block[this.buffered] = PAD_MARKER;
    this.buffered += 1;
    if (this.buffered > PAD_LIMIT_BYTES) {
      this.block.fill(0, this.buffered, BLOCK_BYTES);
      this.processBlock(this.block, 0);
      this.buffered = 0;
    }
    this.block.fill(0, this.buffered, PAD_LIMIT_BYTES);

    const lowBits = (this.totalBytes << 3) >>> 0;
    const highBits = Math.floor(this.totalBytes / BYTES_PER_UINT32_BITS) >>> 0;
    for (let i = 0; i < BYTES_PER_WORD; i += 1) {
      const shift = i * BITS_PER_BYTE;
      this.block[PAD_LIMIT_BYTES + i] = (lowBits >>> shift) & BYTE_MASK;
      this.block[PAD_LIMIT_BYTES + BYTES_PER_WORD + i] = (highBits >>> shift) & BYTE_MASK;
    }
    this.processBlock(this.block, 0);

    let hex = "";
    for (let i = 0; i < STATE_WORDS; i += 1) {
      const word = this.state[i];
      for (let b = 0; b < BYTES_PER_WORD; b += 1) {
        const byte = (word >>> (b * BITS_PER_BYTE)) & BYTE_MASK;
        hex += byte.toString(HEX_RADIX).padStart(HEX_BYTE_WIDTH, "0");
      }
    }
    this.finalizedDigest = hex;
    return hex;
  }

  private processBlock(src: Uint8Array, offset: number): void {
    const w = this.words;
    for (let i = 0; i < WORDS_PER_BLOCK; i += 1) {
      const j = offset + (i << 2);
      w[i] =
        src[j] | (src[j + 1] << BITS_PER_BYTE) |
        (src[j + 2] << (BITS_PER_BYTE * 2)) | (src[j + 3] << (BITS_PER_BYTE * 3));
    }

    let [a, b, c, d] = this.state;
    for (let i = 0; i < MD5_STEPS; i += 1) {
      let f = 0;
      let g = 0;
      if (i < ROUND_1_END) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < ROUND_2_END) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & WORD_INDEX_MASK;
      } else if (i < ROUND_3_END) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & WORD_INDEX_MASK;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & WORD_INDEX_MASK;
      }
      const s = MD5_SHIFTS[i >>> ROUND_INDEX_SHIFT][i & SHIFT_INDEX_MASK];
      const sum = (a + f + w[g] + MD5_K[i]) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + ((sum << s) | (sum >>> (BITS_PER_WORD - s)))) | 0;
    }

    this.state[0] = (this.state[0] + a) >>> 0;
    this.state[1] = (this.state[1] + b) >>> 0;
    this.state[2] = (this.state[2] + c) >>> 0;
    this.state[3] = (this.state[3] + d) >>> 0;
  }
}
