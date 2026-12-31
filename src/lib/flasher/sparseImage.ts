// SPDX-License-Identifier: Apache-2.0

import type { SparseChunk, SparseHeader } from "./types";

type ByteBuf = Uint8Array<ArrayBuffer>;

export const SPARSE_HEADER_MAGIC = 0xed26ff3a;
const FMT = {
  fileHdr: 28, chunkHdr: 12, major: 1, minor: 0, defaultBlk: 4096, blkAlign: 4,
  fillBytes: 4, crcBytes: 4, maxU32: 0xffffffff, wrapChunks: 3, splitHdrs: 2,
} as const;
export const SPARSE_HEADER_BYTES = FMT.fileHdr;
export const SPARSE_BLOCK_BYTES = FMT.defaultBlk;
const CHUNK = { raw: 0xcac1, fill: 0xcac2, dontCare: 0xcac3, crc32: 0xcac4 } as const;
const MIN_SPLIT_OVERHEAD = FMT.fileHdr + FMT.chunkHdr * FMT.wrapChunks;
const HDR_OFF = {
  magic: 0, major: 4, minor: 6, fileHdrSz: 8, chunkHdrSz: 10,
  blkSz: 12, totalBlks: 16, totalChunks: 20, checksum: 24,
} as const;
const CHUNK_OFF = { type: 0, reserved: 2, blocks: 4, totalSz: 8 } as const;

export function isSparseImage(headerBytes: Uint8Array): boolean {
  if (headerBytes.byteLength < FMT.fileHdr) {
    return false;
  }
  const view = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
  return view.getUint32(HDR_OFF.magic, true) === SPARSE_HEADER_MAGIC;
}

export function parseSparseHeader(bytes: Uint8Array): SparseHeader {
  if (bytes.byteLength < FMT.fileHdr) {
    throw new Error(`Sparse header truncated: got ${bytes.byteLength}B, need ${FMT.fileHdr}B`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdr: SparseHeader = {
    magic: view.getUint32(HDR_OFF.magic, true),
    majorVersion: view.getUint16(HDR_OFF.major, true),
    minorVersion: view.getUint16(HDR_OFF.minor, true),
    fileHeaderSize: view.getUint16(HDR_OFF.fileHdrSz, true),
    chunkHeaderSize: view.getUint16(HDR_OFF.chunkHdrSz, true),
    blockSize: view.getUint32(HDR_OFF.blkSz, true),
    totalBlocks: view.getUint32(HDR_OFF.totalBlks, true),
    totalChunks: view.getUint32(HDR_OFF.totalChunks, true),
    imageChecksum: view.getUint32(HDR_OFF.checksum, true),
  };
  if (hdr.magic !== SPARSE_HEADER_MAGIC) {
    throw new Error(`Invalid sparse image magic: 0x${hdr.magic.toString(16)}`);
  }
  if (hdr.majorVersion !== FMT.major) {
    throw new Error(`Unsupported sparse major version: ${hdr.majorVersion}`);
  }
  if (hdr.fileHeaderSize < FMT.fileHdr) {
    throw new Error(`Invalid sparse file header size: ${hdr.fileHeaderSize}`);
  }
  if (hdr.chunkHeaderSize < FMT.chunkHdr) {
    throw new Error(`Invalid sparse chunk header size: ${hdr.chunkHeaderSize}`);
  }
  if (hdr.blockSize === 0 || hdr.blockSize % FMT.blkAlign !== 0) {
    throw new Error(`Invalid sparse block size: ${hdr.blockSize}`);
  }
  if (hdr.totalBlocks === 0) {
    throw new Error("Invalid sparse image total blocks: 0");
  }
  return hdr;
}

function encodeSparseHeader(blockSize: number, totalBlocks: number, totalChunks: number): ByteBuf {
  const bytes = new Uint8Array(FMT.fileHdr);
  const view = new DataView(bytes.buffer);
  view.setUint32(HDR_OFF.magic, SPARSE_HEADER_MAGIC, true);
  view.setUint16(HDR_OFF.major, FMT.major, true);
  view.setUint16(HDR_OFF.minor, FMT.minor, true);
  view.setUint16(HDR_OFF.fileHdrSz, FMT.fileHdr, true);
  view.setUint16(HDR_OFF.chunkHdrSz, FMT.chunkHdr, true);
  view.setUint32(HDR_OFF.blkSz, blockSize, true);
  view.setUint32(HDR_OFF.totalBlks, totalBlocks, true);
  view.setUint32(HDR_OFF.totalChunks, totalChunks, true);
  view.setUint32(HDR_OFF.checksum, 0, true);
  return bytes;
}

function encodeChunkHeader(chunkType: number, outputBlocks: number, totalBytes: number): ByteBuf {
  const bytes = new Uint8Array(FMT.chunkHdr);
  const view = new DataView(bytes.buffer);
  view.setUint16(CHUNK_OFF.type, chunkType, true);
  view.setUint16(CHUNK_OFF.reserved, 0, true);
  view.setUint32(CHUNK_OFF.blocks, outputBlocks, true);
  view.setUint32(CHUNK_OFF.totalSz, totalBytes, true);
  return bytes;
}

function assertSplitLimitValid(maxDownloadSize: number, blockSize: number): void {
  const minSize = MIN_SPLIT_OVERHEAD + blockSize;
  if (maxDownloadSize < minSize) {
    throw new RangeError(`maxDownloadSize (${maxDownloadSize}) < minimum (${minSize})`);
  }
}

async function readSparseChunk(blob: Blob, off: number, hdr: SparseHeader): Promise<SparseChunk> {
  if (off + hdr.chunkHeaderSize > blob.size) {
    throw new Error(`Truncated sparse chunk header at offset ${off}`);
  }
  const view = new DataView(await blob.slice(off, off + FMT.chunkHdr).arrayBuffer());
  const type = view.getUint16(CHUNK_OFF.type, true);
  const outputBlocks = view.getUint32(CHUNK_OFF.blocks, true);
  const totalBytes = view.getUint32(CHUNK_OFF.totalSz, true);
  if (totalBytes < hdr.chunkHeaderSize) {
    throw new Error(`Invalid sparse chunk totalBytes (${totalBytes}) at offset ${off}`);
  }
  if (off + totalBytes > blob.size) {
    throw new Error(`Truncated sparse chunk payload at offset ${off}`);
  }
  return {
    type, outputBlocks, totalBytes,
    dataOffset: off + hdr.chunkHeaderSize, dataBytes: totalBytes - hdr.chunkHeaderSize,
  };
}

class SparseSubImageBuilder {
  private parts: BlobPart[] = [];
  private chunkCount = 0;
  private bodyBytes = 0;
  private cursorBlock = 0;
  hasChunks = false;

  constructor(
    private readonly blockSize: number, private readonly totalBlocks: number,
    private readonly maxDownloadSize: number
  ) {}

  canFitChunk(startBlock: number, outputBlocks: number, wireBytes: number): boolean {
    const gap = startBlock > this.cursorBlock ? FMT.chunkHdr : 0;
    const trail = startBlock + outputBlocks < this.totalBlocks ? FMT.chunkHdr : 0;
    return FMT.fileHdr + this.bodyBytes + gap + wireBytes + trail <= this.maxDownloadSize;
  }

  maxFitRawBlocks(startBlock: number, remainingBlocks: number): number {
    const fullWireBytes = FMT.chunkHdr + remainingBlocks * this.blockSize;
    if (this.canFitChunk(startBlock, remainingBlocks, fullWireBytes)) {
      return remainingBlocks;
    }
    const gap = startBlock > this.cursorBlock ? FMT.chunkHdr : 0;
    const overhead = FMT.fileHdr + this.bodyBytes + gap + FMT.chunkHdr * FMT.splitHdrs;
    const available = this.maxDownloadSize - overhead;
    if (available < this.blockSize) {
      return 0;
    }
    return Math.min(remainingBlocks, Math.floor(available / this.blockSize));
  }

  private pushChunk(type: number, blocks: number, data?: BlobPart, dataBytes = 0): void {
    const totalBytes = FMT.chunkHdr + dataBytes;
    this.parts.push(encodeChunkHeader(type, blocks, totalBytes));
    if (data !== undefined) {
      this.parts.push(data);
    }
    this.chunkCount += 1;
    this.bodyBytes += totalBytes;
  }

  appendDataChunk(start: number, blks: number, type: number, data: BlobPart, bytes: number): void {
    const gapBlocks = start - this.cursorBlock;
    if (gapBlocks > 0) {
      this.pushChunk(CHUNK.dontCare, gapBlocks);
    }
    this.pushChunk(type, blks, data, bytes);
    this.cursorBlock = start + blks;
    this.hasChunks = true;
  }

  flush(): Blob {
    const trailingBlocks = this.totalBlocks - this.cursorBlock;
    if (trailingBlocks > 0) {
      this.pushChunk(CHUNK.dontCare, trailingBlocks);
    }
    const header = encodeSparseHeader(this.blockSize, this.totalBlocks, this.chunkCount);
    const result = new Blob([header, ...this.parts]);
    this.parts = [];
    this.chunkCount = 0;
    this.bodyBytes = 0;
    this.cursorBlock = 0;
    this.hasChunks = false;
    return result;
  }
}

function validateSparseChunk(chunk: SparseChunk, currentBlock: number, header: SparseHeader): void {
  if (chunk.type === CHUNK.crc32) {
    if (chunk.dataBytes !== FMT.crcBytes || chunk.outputBlocks !== 0) {
      throw new Error(`Invalid sparse CRC32 chunk at offset ${chunk.dataOffset}`);
    }
    return;
  }
  if (chunk.type === CHUNK.raw) {
    if (chunk.dataBytes !== chunk.outputBlocks * header.blockSize) {
      throw new Error(`Sparse RAW chunk size mismatch at offset ${chunk.dataOffset}`);
    }
  } else if (chunk.type === CHUNK.fill) {
    if (chunk.dataBytes !== FMT.fillBytes) {
      throw new Error(`Sparse FILL chunk expects ${FMT.fillBytes}B, got ${chunk.dataBytes}`);
    }
  } else if (chunk.type === CHUNK.dontCare) {
    if (chunk.dataBytes !== 0) {
      throw new Error(`Sparse DONT_CARE chunk expects 0B, got ${chunk.dataBytes}`);
    }
  } else {
    throw new Error(`Unknown sparse chunk type: 0x${chunk.type.toString(16)}`);
  }
  if (currentBlock + chunk.outputBlocks > header.totalBlocks) {
    throw new Error(`Sparse chunk exceeds totalBlocks (${header.totalBlocks})`);
  }
}

function* packRawChunkSlices(
  blob: Blob, chunk: SparseChunk, start: number, blkSz: number, builder: SparseSubImageBuilder
): Generator<Blob> {
  let remaining = chunk.outputBlocks;
  let blockPos = start;
  let dataPos = chunk.dataOffset;
  while (remaining > 0) {
    const fitBlocks = builder.maxFitRawBlocks(blockPos, remaining);
    if (fitBlocks === 0) {
      yield builder.flush();
      continue;
    }
    const sliceBytes = fitBlocks * blkSz;
    const slice = blob.slice(dataPos, dataPos + sliceBytes);
    builder.appendDataChunk(blockPos, fitBlocks, CHUNK.raw, slice, sliceBytes);
    blockPos += fitBlocks;
    dataPos += sliceBytes;
    remaining -= fitBlocks;
  }
}

async function parseSparseChunks(blob: Blob, header: SparseHeader): Promise<SparseChunk[]> {
  if (header.fileHeaderSize > blob.size) {
    throw new Error(`Sparse fileHeaderSize (${header.fileHeaderSize}) exceeds image size`);
  }
  const chunks: SparseChunk[] = [];
  let offset = header.fileHeaderSize;
  let currentBlock = 0;
  for (let i = 0; i < header.totalChunks; i += 1) {
    const chunk = await readSparseChunk(blob, offset, header);
    offset += chunk.totalBytes;
    validateSparseChunk(chunk, currentBlock, header);
    currentBlock += chunk.outputBlocks;
    chunks.push(chunk);
  }
  if (currentBlock !== header.totalBlocks) {
    throw new Error(`Sparse block mismatch: ${currentBlock} vs ${header.totalBlocks}`);
  }
  return chunks;
}

async function* splitExistingSparseImage(
  blob: Blob, header: SparseHeader, maxDownloadSize: number
): AsyncGenerator<Blob> {
  assertSplitLimitValid(maxDownloadSize, header.blockSize);
  const chunks = await parseSparseChunks(blob, header);
  const builder = new SparseSubImageBuilder(header.blockSize, header.totalBlocks, maxDownloadSize);
  let blockPos = 0;
  let emittedCount = 0;
  for (const chunk of chunks) {
    if (chunk.type === CHUNK.raw) {
      for (const part of packRawChunkSlices(blob, chunk, blockPos, header.blockSize, builder)) {
        yield part;
        emittedCount += 1;
      }
    } else if (chunk.type === CHUNK.fill && chunk.outputBlocks > 0) {
      const fillEnd = chunk.dataOffset + FMT.fillBytes;
      const fillBytes = new Uint8Array(await blob.slice(chunk.dataOffset, fillEnd).arrayBuffer());
      const fillChunkBytes = FMT.chunkHdr + FMT.fillBytes;
      if (!builder.canFitChunk(blockPos, chunk.outputBlocks, fillChunkBytes)) {
        yield builder.flush();
        emittedCount += 1;
      }
      builder.appendDataChunk(blockPos, chunk.outputBlocks, CHUNK.fill, fillBytes, FMT.fillBytes);
    }
    blockPos += chunk.outputBlocks;
  }
  if (builder.hasChunks || emittedCount === 0) {
    yield builder.flush();
  }
}

async function* splitRawImageAsSparse(blob: Blob, maxDownloadSize: number): AsyncGenerator<Blob> {
  const blockSize = FMT.defaultBlk;
  assertSplitLimitValid(maxDownloadSize, blockSize);
  const totalBlocks = Math.ceil(blob.size / blockSize);
  if (totalBlocks > FMT.maxU32) {
    throw new RangeError(`Image exceeds maximum sparse block count: ${totalBlocks}`);
  }
  const builder = new SparseSubImageBuilder(blockSize, totalBlocks, maxDownloadSize);
  let blockOffset = 0;
  while (blockOffset < totalBlocks) {
    const chunkBlocks = builder.maxFitRawBlocks(blockOffset, totalBlocks - blockOffset);
    const byteStart = blockOffset * blockSize;
    const desiredBytes = chunkBlocks * blockSize;
    const byteEnd = Math.min(blob.size, byteStart + desiredBytes);
    const padBytes = desiredBytes - (byteEnd - byteStart);
    const slice = blob.slice(byteStart, byteEnd);
    const dataPart = padBytes > 0 ? new Blob([slice, new Uint8Array(padBytes)]) : slice;
    builder.appendDataChunk(blockOffset, chunkBlocks, CHUNK.raw, dataPart, desiredBytes);
    yield builder.flush();
    blockOffset += chunkBlocks;
  }
}

export async function* splitSparseImage(blob: Blob, maxDownloadSize: number): AsyncGenerator<Blob> {
  if (!Number.isFinite(maxDownloadSize) || maxDownloadSize < 1) {
    throw new RangeError(`Invalid maxDownloadSize: ${maxDownloadSize}`);
  }
  const effectiveLimit = Math.min(Math.floor(maxDownloadSize), FMT.maxU32);
  if (blob.size <= effectiveLimit) {
    yield blob;
    return;
  }
  const hdrBuf = await blob.slice(0, Math.min(FMT.fileHdr, blob.size)).arrayBuffer();
  const headerSlice = new Uint8Array(hdrBuf);
  if (isSparseImage(headerSlice)) {
    yield* splitExistingSparseImage(blob, parseSparseHeader(headerSlice), effectiveLimit);
    return;
  }
  yield* splitRawImageAsSparse(blob, effectiveLimit);
}
