// SPDX-License-Identifier: Apache-2.0
import { crc32 } from "node:zlib";

export type ZipEntryInput = readonly [string, string | Uint8Array];

interface ZipEntryParts {
  local: Uint8Array;
  body: Uint8Array;
  central: Uint8Array;
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_HEADER_SIG = 0x06054b50;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const EOCD_BYTES = 22;
const LOCAL_CRC_OFFSET = 14;
const LOCAL_COMPRESSED_SIZE_OFFSET = 18;
const LOCAL_UNCOMPRESSED_SIZE_OFFSET = 22;
const LOCAL_NAME_LEN_OFFSET = 26;
const CENTRAL_CRC_OFFSET = 16;
const CENTRAL_COMPRESSED_SIZE_OFFSET = 20;
const CENTRAL_UNCOMPRESSED_SIZE_OFFSET = 24;
const CENTRAL_NAME_LEN_OFFSET = 28;
const CENTRAL_LOCAL_HEADER_OFFSET = 42;
const EOCD_DISK_ENTRIES_OFFSET = 8;
const EOCD_TOTAL_ENTRIES_OFFSET = 10;
const EOCD_CENTRAL_SIZE_OFFSET = 12;
const EOCD_CENTRAL_OFFSET = 16;
const DEFAULT_BINARY_FILE_BYTES = 64;

const textEncoder = new TextEncoder();

function buildZipEntry(
  entryName: string,
  raw: string | Uint8Array,
  offset: number,
): ZipEntryParts {
  const nameBytes = textEncoder.encode(entryName);
  const body = typeof raw === "string" ? textEncoder.encode(raw) : raw;
  const local = new Uint8Array(LOCAL_HEADER_BYTES + nameBytes.length);
  const central = new Uint8Array(CENTRAL_HEADER_BYTES + nameBytes.length);
  const localView = new DataView(local.buffer);
  const centralView = new DataView(central.buffer);
  const checksum = crc32(body);

  localView.setUint32(0, LOCAL_FILE_HEADER_SIG, true);
  centralView.setUint32(0, CENTRAL_DIR_HEADER_SIG, true);
  localView.setUint32(LOCAL_CRC_OFFSET, checksum, true);
  centralView.setUint32(CENTRAL_CRC_OFFSET, checksum, true);
  localView.setUint32(LOCAL_COMPRESSED_SIZE_OFFSET, body.length, true);
  centralView.setUint32(CENTRAL_COMPRESSED_SIZE_OFFSET, body.length, true);
  localView.setUint32(LOCAL_UNCOMPRESSED_SIZE_OFFSET, body.length, true);
  centralView.setUint32(CENTRAL_UNCOMPRESSED_SIZE_OFFSET, body.length, true);
  localView.setUint16(LOCAL_NAME_LEN_OFFSET, nameBytes.length, true);
  centralView.setUint16(CENTRAL_NAME_LEN_OFFSET, nameBytes.length, true);
  centralView.setUint32(CENTRAL_LOCAL_HEADER_OFFSET, offset, true);
  local.set(nameBytes, LOCAL_HEADER_BYTES);
  central.set(nameBytes, CENTRAL_HEADER_BYTES);

  return { local, body, central };
}

export function makeZipFile(name: string, entries: readonly ZipEntryInput[]): File {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const [entryName, raw] of entries) {
    const built = buildZipEntry(entryName, raw, offset);
    locals.push(built.local, built.body);
    centrals.push(built.central);
    offset += built.local.length + built.body.length;
  }

  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(EOCD_BYTES);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, EOCD_HEADER_SIG, true);
  eocdView.setUint16(EOCD_DISK_ENTRIES_OFFSET, entries.length, true);
  eocdView.setUint16(EOCD_TOTAL_ENTRIES_OFFSET, entries.length, true);
  eocdView.setUint32(EOCD_CENTRAL_SIZE_OFFSET, centralSize, true);
  eocdView.setUint32(EOCD_CENTRAL_OFFSET, offset, true);

  const parts = [...locals, ...centrals, eocd].map((part) => new Uint8Array(part));
  return new File(parts, name);
}

export function makeBinaryFile(name: string, size = DEFAULT_BINARY_FILE_BYTES): File {
  return new File(size > 0 ? [new Uint8Array(size)] : [], name);
}
