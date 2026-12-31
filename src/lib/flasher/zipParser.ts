// SPDX-License-Identifier: Apache-2.0

export interface ZipEntryRecord {
  filename: string;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const EOCD_OFF = {
  sig: 0, disk: 4, dirDisk: 6, diskEntries: 8,
  totalEntries: 10, dirSize: 12, dirOffset: 16, commentLen: 20,
} as const;
const ZIP64_LOC_OFF = {
  sig: 0, eocdDisk: 4, eocdOffset: 8, totalDisks: 16,
} as const;
const ZIP64_EOCD_OFF = {
  sig: 0, recordSize: 4, disk: 16, dirDisk: 20,
  diskEntries: 24, totalEntries: 32, dirSize: 40, dirOffset: 48,
} as const;
const CD_OFF = {
  sig: 0, flags: 8, method: 10, crc32: 16, compSize: 20, uncompSize: 24,
  nameLen: 28, extraLen: 30, commentLen: 32, diskStart: 34, localOffset: 42,
} as const;
const LFH_OFF = {
  sig: 0, flags: 6, method: 8, nameLen: 26, extraLen: 28,
} as const;
const ZIP = {
  eocdSig: 0x06054b50, locSig: 0x07064b50, z64Sig: 0x06064b50, cdSig: 0x02014b50,
  lfhSig: 0x04034b50, eocdHdr: 22, locHdr: 20, z64Hdr: 56, cdHdr: 46, lfhHdr: 30,
  extraHdr: 4, extraSzOff: 2, store: 0, deflate: 8, encMask: 0x0041, utf8Flag: 0x0800,
  zip64Id: 0x0001, u16Max: 0xffff, u32Max: 0xffffffff, crcPoly: 0xedb88320, maxEntries: 65536,
} as const;
const ZIP64_EOCD_PREFIX_BYTES = 12;
const MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_DEFLATE_BYTES = 256 * 1024 * 1024;
const MULTI_DISK_ERROR = "Multi-disk ZIP archives are not supported";

const utf8StrictDecoder = new TextDecoder("utf-8", { fatal: true });
const utf8ReplaceDecoder = new TextDecoder("utf-8", { fatal: false });
const CRC32_TABLE = new Uint32Array(256);
for (let byte = 0; byte < 256; byte += 1) {
  let crc = byte;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = (crc & 1) !== 0 ? (crc >>> 1) ^ ZIP.crcPoly : crc >>> 1;
  }
  CRC32_TABLE[byte] = crc >>> 0;
}

interface DirectoryBounds {
  totalEntries: number;
  centralDirSize: number;
  centralDirOffset: number;
  dirEndLimit: number;
}

function assertZip(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

const isSafeNonNegativeInt = (v: number): boolean => Number.isSafeInteger(v) && v >= 0;
const fitsInRange = (offset: number, length: number, limit: number): boolean =>
  offset >= 0 && length >= 0 && offset <= limit && length <= limit - offset;

function updateCrc32(crc: number, bytes: Uint8Array): number {
  let next = crc;
  for (let index = 0; index < bytes.byteLength; index += 1) {
    next = CRC32_TABLE[(next ^ bytes[index]) & 0xff] ^ (next >>> 8);
  }
  return next;
}

function readSafeUint64(view: DataView, offset: number): number {
  const value = view.getBigUint64(offset, true);
  assertZip(value <= BigInt(Number.MAX_SAFE_INTEGER), "ZIP64 value exceeds safe integer range");
  return Number(value);
}

async function readSlice(blob: Blob, start: number, length: number): Promise<DataView> {
  assertZip(fitsInRange(start, length, blob.size), "ZIP archive read extends past end of file");
  const buffer = await blob.slice(start, start + length).arrayBuffer();
  assertZip(buffer.byteLength === length, "Unexpected EOF while reading ZIP archive");
  return new DataView(buffer);
}

function findEocdOffsetInTail(view: DataView): number {
  for (let offset = view.byteLength - ZIP.eocdHdr; offset >= 0; offset -= 1) {
    const isSig = view.getUint32(offset + EOCD_OFF.sig, true) === ZIP.eocdSig;
    const end = offset + ZIP.eocdHdr + view.getUint16(offset + EOCD_OFF.commentLen, true);
    if (isSig && end === view.byteLength) {
      return offset;
    }
  }
  throw new Error("ZIP End of Central Directory record not found");
}

async function readZip64Eocd(blob: Blob, offset: number, limit: number, bounds: DirectoryBounds) {
  assertZip(fitsInRange(offset, ZIP.z64Hdr, limit), "ZIP64 EOCD bad offset");
  const view = await readSlice(blob, offset, ZIP.z64Hdr);
  assertZip(view.getUint32(ZIP64_EOCD_OFF.sig, true) === ZIP.z64Sig, "Invalid ZIP64 EOCD sig");
  const recordSize = readSafeUint64(view, ZIP64_EOCD_OFF.recordSize);
  assertZip(recordSize >= ZIP.z64Hdr - ZIP64_EOCD_PREFIX_BYTES &&
    recordSize <= limit - offset - ZIP64_EOCD_PREFIX_BYTES, "Invalid ZIP64 EOCD");
  const totalEntries = readSafeUint64(view, ZIP64_EOCD_OFF.totalEntries);
  const centralDirSize = readSafeUint64(view, ZIP64_EOCD_OFF.dirSize);
  const centralDirOffset = readSafeUint64(view, ZIP64_EOCD_OFF.dirOffset);
  assertZip(view.getUint32(ZIP64_EOCD_OFF.disk, true) === 0 &&
    view.getUint32(ZIP64_EOCD_OFF.dirDisk, true) === 0 &&
    readSafeUint64(view, ZIP64_EOCD_OFF.diskEntries) === totalEntries, MULTI_DISK_ERROR);
  assertZip((bounds.totalEntries === ZIP.u16Max || bounds.totalEntries === totalEntries) &&
    (bounds.centralDirSize === ZIP.u32Max || bounds.centralDirSize === centralDirSize) &&
    (bounds.centralDirOffset === ZIP.u32Max || bounds.centralDirOffset === centralDirOffset),
    "ZIP64 EOCD disagrees with 32-bit EOCD");
  bounds.totalEntries = totalEntries;
  bounds.centralDirSize = centralDirSize;
  bounds.centralDirOffset = centralDirOffset;
  bounds.dirEndLimit = offset;
}

async function resolveDirectoryBounds(blob: Blob, eocdAbs: number, view: DataView, off: number) {
  const disk = view.getUint16(off + EOCD_OFF.disk, true);
  const dirDisk = view.getUint16(off + EOCD_OFF.dirDisk, true);
  const diskCount = view.getUint16(off + EOCD_OFF.diskEntries, true);
  const bounds: DirectoryBounds = {
    totalEntries: view.getUint16(off + EOCD_OFF.totalEntries, true),
    centralDirSize: view.getUint32(off + EOCD_OFF.dirSize, true),
    centralDirOffset: view.getUint32(off + EOCD_OFF.dirOffset, true),
    dirEndLimit: eocdAbs,
  };
  if (eocdAbs >= ZIP.locHdr) {
    const locOff = eocdAbs - ZIP.locHdr;
    const locView = await readSlice(blob, locOff, ZIP.locHdr);
    if (locView.getUint32(ZIP64_LOC_OFF.sig, true) === ZIP.locSig) {
      assertZip(locView.getUint32(ZIP64_LOC_OFF.eocdDisk, true) === 0 &&
        locView.getUint32(ZIP64_LOC_OFF.totalDisks, true) <= 1 &&
        (disk === 0 || disk === ZIP.u16Max) && (dirDisk === 0 || dirDisk === ZIP.u16Max),
        MULTI_DISK_ERROR);
      await readZip64Eocd(blob, readSafeUint64(locView, ZIP64_LOC_OFF.eocdOffset), locOff, bounds);
      assertZip(diskCount === ZIP.u16Max || diskCount === bounds.totalEntries, MULTI_DISK_ERROR);
      return bounds;
    }
  }
  assertZip(disk === 0 && dirDisk === 0 && diskCount === bounds.totalEntries, MULTI_DISK_ERROR);
  assertZip(bounds.centralDirSize !== ZIP.u32Max && bounds.centralDirOffset !== ZIP.u32Max,
    "Missing ZIP64 End of Central Directory locator");
  return bounds;
}

function findZip64Extra(view: DataView, start: number, length: number): [number, number] {
  for (let cursor = start, end = start + length; cursor + ZIP.extraHdr <= end; ) {
    const fieldEnd = cursor + ZIP.extraHdr + view.getUint16(cursor + ZIP.extraSzOff, true);
    assertZip(fieldEnd <= end, "Truncated ZIP extra field");
    if (view.getUint16(cursor, true) === ZIP.zip64Id) {
      return [cursor + ZIP.extraHdr, fieldEnd];
    }
    cursor = fieldEnd;
  }
  throw new Error("Missing required ZIP64 extra field");
}

function resolveZip64ExtraFields(
  view: DataView, extraStart: number, extraLength: number, entry: ZipEntryRecord, diskStart: number,
): void {
  if (entry.uncompressedSize !== ZIP.u32Max && entry.compressedSize !== ZIP.u32Max &&
    entry.localHeaderOffset !== ZIP.u32Max && diskStart !== ZIP.u16Max) {
    assertZip(diskStart === 0, MULTI_DISK_ERROR);
    return;
  }
  const [dataStart, dataEnd] = findZip64Extra(view, extraStart, extraLength);
  let cursor = dataStart;
  for (const key of ["uncompressedSize", "compressedSize", "localHeaderOffset"] as const) {
    if (entry[key] === ZIP.u32Max) {
      assertZip(cursor + 8 <= dataEnd, "Truncated ZIP64 extra field");
      entry[key] = readSafeUint64(view, cursor);
      cursor += 8;
    }
  }
  if (diskStart === ZIP.u16Max) {
    assertZip(cursor + 4 <= dataEnd, "Truncated ZIP64 extra field");
    diskStart = view.getUint32(cursor, true);
  }
  assertZip(diskStart === 0, MULTI_DISK_ERROR);
}

function decodeEntryFilename(bytes: Uint8Array, flags: number): string {
  try {
    return ((flags & ZIP.utf8Flag) !== 0 ? utf8StrictDecoder : utf8ReplaceDecoder).decode(bytes);
  } catch {
    throw new Error("Invalid UTF-8 filename in ZIP Central Directory");
  }
}

function parseCentralDirectoryRecord(
  view: DataView, offset: number, dirOffset: number, entries: ZipEntryRecord[],
): number {
  assertZip(view.getUint32(offset + CD_OFF.sig, true) === ZIP.cdSig, "Bad CD signature");
  const flags = view.getUint16(offset + CD_OFF.flags, true);
  const method = view.getUint16(offset + CD_OFF.method, true);
  const nameLen = view.getUint16(offset + CD_OFF.nameLen, true);
  const extraLen = view.getUint16(offset + CD_OFF.extraLen, true);
  const nameStart = offset + ZIP.cdHdr;
  const extraStart = nameStart + nameLen;
  const nextOffset = extraStart + extraLen + view.getUint16(offset + CD_OFF.commentLen, true);
  assertZip(nextOffset <= view.byteLength, "Truncated ZIP Central Directory record");
  const nameBytes = new Uint8Array(view.buffer, view.byteOffset + nameStart, nameLen);
  const filename = decodeEntryFilename(nameBytes, flags);
  assertZip((flags & ZIP.encMask) === 0, `Encrypted ZIP entry not supported: ${filename}`);
  const entry: ZipEntryRecord = {
    filename,
    compressionMethod: method,
    crc32: view.getUint32(offset + CD_OFF.crc32, true),
    compressedSize: view.getUint32(offset + CD_OFF.compSize, true),
    uncompressedSize: view.getUint32(offset + CD_OFF.uncompSize, true),
    localHeaderOffset: view.getUint32(offset + CD_OFF.localOffset, true),
  };
  const diskStart = view.getUint16(offset + CD_OFF.diskStart, true);
  resolveZip64ExtraFields(view, extraStart, extraLen, entry, diskStart);
  const start = entry.localHeaderOffset;
  assertZip(fitsInRange(start, ZIP.lfhHdr, dirOffset) &&
    fitsInRange(start + ZIP.lfhHdr, entry.compressedSize, dirOffset),
    `ZIP entry extends past Central Directory: ${filename}`);
  assertZip(method !== ZIP.store || entry.compressedSize === entry.uncompressedSize,
    `Stored ZIP entry size mismatch for ${filename}`);
  entries.push(entry);
  return nextOffset;
}

export async function readZipDirectory(blob: Blob): Promise<ZipEntryRecord[]> {
  assertZip(blob.size >= ZIP.eocdHdr, "Archive is too small to be a valid ZIP file");
  const tailStart = Math.max(0, blob.size - (ZIP.eocdHdr + ZIP.u16Max));
  const tailView = await readSlice(blob, tailStart, blob.size - tailStart);
  const eocdOffset = findEocdOffsetInTail(tailView);
  const bounds = await resolveDirectoryBounds(blob, tailStart + eocdOffset, tailView, eocdOffset);
  assertZip(bounds.totalEntries <= ZIP.maxEntries, "ZIP archive exceeds maximum entry count");
  assertZip(bounds.centralDirSize <= MAX_CENTRAL_DIR_BYTES, "ZIP Central Directory too large");
  assertZip(fitsInRange(bounds.centralDirOffset, bounds.centralDirSize, bounds.dirEndLimit),
    "ZIP Central Directory extends past end of archive");
  const dirView = await readSlice(blob, bounds.centralDirOffset, bounds.centralDirSize);
  const entries: ZipEntryRecord[] = [];
  let offset = 0;
  while (entries.length < bounds.totalEntries) {
    assertZip(offset + ZIP.cdHdr <= dirView.byteLength, "Truncated ZIP CD");
    offset = parseCentralDirectoryRecord(dirView, offset, bounds.centralDirOffset, entries);
  }
  assertZip(offset === dirView.byteLength, "ZIP Central Directory size mismatch");
  return entries;
}

async function resolveEntryDataSlice(blob: Blob, entry: ZipEntryRecord, maxBytes?: number) {
  if (maxBytes !== undefined && !isSafeNonNegativeInt(maxBytes)) {
    throw new RangeError(`Invalid maxBytes limit: ${maxBytes}`);
  }
  assertZip(isSafeNonNegativeInt(entry.localHeaderOffset) &&
    isSafeNonNegativeInt(entry.compressedSize) && isSafeNonNegativeInt(entry.uncompressedSize) &&
    isSafeNonNegativeInt(entry.crc32) && entry.crc32 <= ZIP.u32Max,
    `Invalid ZIP entry sizes or offset for ${entry.filename}`);
  const method = entry.compressionMethod;
  assertZip(method === ZIP.store || method === ZIP.deflate, `Unsupported: ${method}`);
  assertZip(method !== ZIP.store || entry.compressedSize === entry.uncompressedSize,
    "Stored ZIP entry size mismatch");
  assertZip(maxBytes === undefined || entry.uncompressedSize <= maxBytes, "Exceeds maxBytes limit");
  const offset = entry.localHeaderOffset;
  assertZip(fitsInRange(offset, ZIP.lfhHdr, blob.size), "Local header out of range");
  const view = await readSlice(blob, offset, ZIP.lfhHdr);
  assertZip(view.getUint32(LFH_OFF.sig, true) === ZIP.lfhSig, "Invalid local header signature");
  assertZip((view.getUint16(LFH_OFF.flags, true) & ZIP.encMask) === 0, "Encrypted ZIP");
  assertZip(view.getUint16(LFH_OFF.method, true) === method, "Local header method mismatch");
  const headerBytes =
    ZIP.lfhHdr + view.getUint16(LFH_OFF.nameLen, true) + view.getUint16(LFH_OFF.extraLen, true);
  assertZip(fitsInRange(offset, headerBytes, blob.size), "Local header overflow");
  const dataStart = offset + headerBytes;
  assertZip(fitsInRange(dataStart, entry.compressedSize, blob.size), "Entry payload out of bounds");
  return blob.slice(dataStart, dataStart + entry.compressedSize);
}

async function inflateBoundedChunks(slice: Blob, entry: ZipEntryRecord, maxBytes: number) {
  const byteLimit = Math.min(entry.uncompressedSize, maxBytes);
  const reader = slice.stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let totalBytes = 0;
  let crc: number = ZIP.u32Max;
  try {
    for (let step = await reader.read(); !step.done; step = await reader.read()) {
      assertZip(step.value.byteLength <= byteLimit - totalBytes, "ZIP entry output exceeds limit");
      if (step.value.byteLength > 0) {
        crc = updateCrc32(crc, step.value);
        chunks.push(step.value);
        totalBytes += step.value.byteLength;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  assertZip(totalBytes === entry.uncompressedSize, `Decompressed size mismatch: ${entry.filename}`);
  assertZip(((crc ^ ZIP.u32Max) >>> 0) === entry.crc32, `ZIP CRC-32 mismatch: ${entry.filename}`);
  return chunks;
}

export async function readZipEntryBlob(
  blob: Blob, entry: ZipEntryRecord, maxBytes?: number,
): Promise<Blob> {
  const deflateLimit = maxBytes ?? DEFAULT_MAX_DEFLATE_BYTES;
  const limit = entry.compressionMethod === ZIP.deflate ? deflateLimit : maxBytes;
  const dataSlice = await resolveEntryDataSlice(blob, entry, limit);
  return entry.compressionMethod === ZIP.store
    ? dataSlice
    : new Blob(await inflateBoundedChunks(dataSlice, entry, deflateLimit));
}

export async function readZipEntryBytes(
  blob: Blob, entry: ZipEntryRecord, maxBytes?: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const deflateLimit = maxBytes ?? DEFAULT_MAX_DEFLATE_BYTES;
  const limit = entry.compressionMethod === ZIP.deflate ? deflateLimit : maxBytes;
  const dataSlice = await resolveEntryDataSlice(blob, entry, limit);
  if (entry.compressionMethod === ZIP.store) {
    const bytes = new Uint8Array(await dataSlice.arrayBuffer());
    assertZip(bytes.byteLength === entry.uncompressedSize, `Unexpected EOF: ${entry.filename}`);
    assertZip(((updateCrc32(ZIP.u32Max, bytes) ^ ZIP.u32Max) >>> 0) === entry.crc32,
      `ZIP CRC-32 mismatch: ${entry.filename}`);
    return bytes;
  }
  const chunks = await inflateBoundedChunks(dataSlice, entry, deflateLimit);
  const [only] = chunks;
  if (chunks.length === 1 && only.byteOffset === 0 && only.byteLength === only.buffer.byteLength) {
    return only;
  }
  const merged = new Uint8Array(entry.uncompressedSize);
  for (let index = 0, offset = 0; index < chunks.length; index += 1) {
    merged.set(chunks[index], offset);
    offset += chunks[index].byteLength;
  }
  return merged;
}
