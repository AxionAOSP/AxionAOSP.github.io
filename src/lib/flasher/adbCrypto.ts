// SPDX-License-Identifier: Apache-2.0
import forge from "node-forge";
import { StreamingMd5 } from "./streamingMd5";

export interface AdbKeyPair {
  privateKeyPem: string;
  publicKeyPayload: Uint8Array<ArrayBuffer>;
  fingerprint: string;
}

interface ForgeRsaKeyGenState {
  keys: forge.pki.rsa.KeyPair | null;
}

interface ForgeRsaPrng {
  getBytesSync(count: number): string;
}

interface ForgeRsaKeyGenOptions {
  prng?: ForgeRsaPrng;
}

interface ForgeRsaSteppable {
  createKeyPairGenerationState(
    bits: number, e: number, options?: ForgeRsaKeyGenOptions,
  ): ForgeRsaKeyGenState;
  stepKeyPairGenerationState(state: ForgeRsaKeyGenState, maxMillis: number): boolean;
}

const BITS_PER_BYTE = 8;
const BYTES_PER_WORD = 4;
const BITS_PER_WORD = 32;
const BYTE_MASK = 0xff;
const HEX_RADIX = 16;
const DECIMAL_RADIX = 10;
const HEX_CHARS_PER_BYTE = 2;
const RSA_MODULUS_BITS = 2048;
const RSA_MODULUS_BYTES = RSA_MODULUS_BITS / BITS_PER_BYTE;
const RSA_MODULUS_WORDS = RSA_MODULUS_BYTES / BYTES_PER_WORD;
const RSA_PUBLIC_EXPONENT = 0x10001;
const RSA_PUBLIC_EXPONENT_BYTES = new Uint8Array([0x01, 0x00, 0x01]);
const SUPPORTED_EXPONENT_THREE = 3;
const SUPPORTED_EXPONENT_F4 = 65537;
const MAX_PRIME_BIT_DIFF = 4;
const KEYGEN_STEP_BUDGET_MS = 50;
const MAX_RANDOM_CHUNK_BYTES = 65536;
const BIG_ONE = forge.jsbn.BigInteger.ONE;
const PUBKEY_WORDS_OFFSET = 0;
const PUBKEY_N0INV_OFFSET = 4;
const PUBKEY_MODULUS_OFFSET = 8;
const PUBKEY_RR_OFFSET = PUBKEY_MODULUS_OFFSET + RSA_MODULUS_BYTES;
const PUBKEY_EXPONENT_OFFSET = PUBKEY_RR_OFFSET + RSA_MODULUS_BYTES;
const ANDROID_PUBKEY_STRUCT_BYTES = PUBKEY_EXPONENT_OFFSET + BYTES_PER_WORD;
const ANDROID_PUBKEY_BASE64_BYTES = Math.ceil(ANDROID_PUBKEY_STRUCT_BYTES / 3) * 4;
const PAYLOAD_FRAMING_BYTES = 2;
const MAX_ADB_AUTH_PUBLICKEY_BYTES = 4096;
const ASCII_CONTROL_MAX = 0x1f;
const ASCII_DELETE = 0x7f;
const ADB_TOKEN_BYTES = 20;
const PKCS1_ZERO_BYTE = 0x00;
const PKCS1_BLOCK_TYPE_SIGN = 0x01;
const PKCS1_PADDING_BYTE = 0xff;
const PKCS1_PADDING_START = 2;
const DEFAULT_ADB_IDENTITY = "webflasher@axionos.org";

const SHA1_DIGEST_INFO_PREFIX = new Uint8Array([
  0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e,
  0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14,
]);

const textEncoder = new TextEncoder();

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= ASCII_CONTROL_MAX || code === ASCII_DELETE) {
      return true;
    }
  }
  return false;
}

function validateIdentity(identity: string): void {
  if (identity.length === 0 || /\s/.test(identity) || hasAsciiControlChar(identity)) {
    throw new Error("Invalid ADB key identity");
  }
  const encodedLen =
    ANDROID_PUBKEY_BASE64_BYTES + textEncoder.encode(identity).byteLength + PAYLOAD_FRAMING_BYTES;
  if (encodedLen > MAX_ADB_AUTH_PUBLICKEY_BYTES) {
    throw new Error(`ADB public key payload exceeds ${MAX_ADB_AUTH_PUBLICKEY_BYTES} bytes`);
  }
}

function bigIntToFixedBytesLe(
  value: forge.jsbn.BigInteger, byteLength: number,
): Uint8Array<ArrayBuffer> {
  if (value.signum() < 0) {
    throw new Error("Expected non-negative BigInteger");
  }
  const hex = value.toString(HEX_RADIX);
  const targetHexLen = byteLength * HEX_CHARS_PER_BYTE;
  if (hex.length > targetHexLen) {
    throw new Error(`BigInteger exceeds ${byteLength} bytes`);
  }
  const padded = hex.padStart(targetHexLen, "0");
  const out = new Uint8Array(new ArrayBuffer(byteLength));
  for (let i = 0; i < byteLength; i += 1) {
    const s = i * HEX_CHARS_PER_BYTE;
    out[byteLength - 1 - i] = Number.parseInt(padded.slice(s, s + HEX_CHARS_PER_BYTE), HEX_RADIX);
  }
  return out;
}

function rawStringToFixedBytes(raw: string, byteLength: number): Uint8Array<ArrayBuffer> {
  if (raw.length > byteLength) {
    throw new Error(`Signature exceeds ${byteLength} bytes`);
  }
  const out = new Uint8Array(new ArrayBuffer(byteLength));
  const offset = byteLength - raw.length;
  for (let i = 0; i < raw.length; i += 1) {
    out[offset + i] = raw.charCodeAt(i) & BYTE_MASK;
  }
  return out;
}

function parseSupportedExponent(exponent: forge.jsbn.BigInteger): number {
  if (exponent.signum() <= 0 || exponent.bitLength() > BITS_PER_WORD) {
    throw new Error(`Unsupported RSA public exponent: ${exponent.toString(DECIMAL_RADIX)}`);
  }
  const value = Number.parseInt(exponent.toString(HEX_RADIX), HEX_RADIX) >>> 0;
  if (value !== SUPPORTED_EXPONENT_THREE && value !== SUPPORTED_EXPONENT_F4) {
    throw new Error(`Unsupported RSA public exponent: ${value}`);
  }
  return value;
}

function validateRsaModulus(modulus: forge.jsbn.BigInteger): void {
  if (modulus.signum() <= 0) {
    throw new Error("Invalid RSA modulus: expected positive integer");
  }
  const modulusBitLen = modulus.bitLength();
  if (Math.ceil(modulusBitLen / BITS_PER_BYTE) !== RSA_MODULUS_BYTES) {
    throw new Error(`Unsupported RSA modulus size: ${modulusBitLen} bits`);
  }
  if ((modulus.intValue() & 1) === 0) {
    throw new Error("Invalid RSA modulus: expected odd integer");
  }
}

const BI_ZERO = BigInt(0);
const BI_ONE = BigInt(1);

function toBigInt(value: forge.jsbn.BigInteger): bigint {
  return BigInt(`0x${value.toString(16)}`);
}

function validatePrivateKey(privateKey: forge.pki.rsa.PrivateKey): void {
  const { n, e, d, p, q, dP, dQ, qInv } = privateKey;
  validateRsaModulus(n);
  parseSupportedExponent(e);
  const required: Array<forge.jsbn.BigInteger | null | undefined> = [d, p, q, dP, dQ, qInv];
  if (required.some((param) => param === undefined || param === null)) {
    throw new Error("Invalid RSA private key CRT parameters");
  }
  if (d.compareTo(BIG_ONE) <= 0 || d.compareTo(n) >= 0) {
    throw new Error("Invalid RSA private exponent");
  }
  if (
    p.compareTo(BIG_ONE) <= 0 || p.compareTo(n) >= 0 ||
    q.compareTo(BIG_ONE) <= 0 || q.compareTo(n) >= 0 ||
    p.equals(q) || Math.abs(p.bitLength() - q.bitLength()) > MAX_PRIME_BIT_DIFF
  ) {
    throw new Error("Invalid RSA private key CRT factors");
  }
  const [nBi, eBi, dBi, pBi, qBi, dPBi, dQBi, qInvBi] = [n, e, d, p, q, dP, dQ, qInv].map(toBigInt);
  if (pBi * qBi !== nBi) {
    throw new Error("Invalid RSA private key CRT factors");
  }
  const pMinus1 = pBi - BI_ONE;
  const qMinus1 = qBi - BI_ONE;
  if (
    dPBi <= BI_ZERO || dPBi >= pMinus1 ||
    dQBi <= BI_ZERO || dQBi >= qMinus1 ||
    qInvBi <= BI_ZERO || qInvBi >= pBi
  ) {
    throw new Error("Invalid RSA private key CRT parameters");
  }
  const ed = eBi * dBi;
  if (
    ed % pMinus1 !== BI_ONE || ed % qMinus1 !== BI_ONE ||
    dBi % pMinus1 !== dPBi || dBi % qMinus1 !== dQBi ||
    (qBi * qInvBi) % pBi !== BI_ONE
  ) {
    throw new Error("Invalid RSA private key CRT congruences");
  }
}

function parseAndValidatePrivateKey(privateKeyPem: string): forge.pki.rsa.PrivateKey {
  if (privateKeyPem.trim().length === 0) {
    throw new Error("Invalid RSA private key PEM");
  }
  const privateKey = forge.pki.privateKeyFromPem(privateKeyPem);
  validatePrivateKey(privateKey);
  return privateKey;
}

function computeAndroidPubkeyStruct(
  rsaPublicKey: forge.pki.rsa.PublicKey,
): Uint8Array<ArrayBuffer> {
  validateRsaModulus(rsaPublicKey.n);
  const exponent = parseSupportedExponent(rsaPublicKey.e);
  const r32 = BIG_ONE.shiftLeft(BITS_PER_WORD);
  const n0InvBig = r32.subtract(rsaPublicKey.n.mod(r32).modInverse(r32)).mod(r32);
  const n0inv = Number.parseInt(n0InvBig.toString(HEX_RADIX), HEX_RADIX) >>> 0;
  const r = BIG_ONE.shiftLeft(RSA_MODULUS_BITS).mod(rsaPublicKey.n);
  const rr = r.multiply(r).mod(rsaPublicKey.n);

  const buffer = new Uint8Array(new ArrayBuffer(ANDROID_PUBKEY_STRUCT_BYTES));
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  view.setUint32(PUBKEY_WORDS_OFFSET, RSA_MODULUS_WORDS, true);
  view.setUint32(PUBKEY_N0INV_OFFSET, n0inv, true);
  buffer.set(bigIntToFixedBytesLe(rsaPublicKey.n, RSA_MODULUS_BYTES), PUBKEY_MODULUS_OFFSET);
  buffer.set(bigIntToFixedBytesLe(rr, RSA_MODULUS_BYTES), PUBKEY_RR_OFFSET);
  view.setUint32(PUBKEY_EXPONENT_OFFSET, exponent, true);
  return buffer;
}

function encodePayloadFromStruct(
  structBytes: Uint8Array, identity: string,
): Uint8Array<ArrayBuffer> {
  validateIdentity(identity);
  const base64 = forge.util.binary.base64.encode(structBytes);
  return textEncoder.encode(`${base64} ${identity}\0`);
}

export function encodeAndroidPublicKey(
  rsaPublicKey: forge.pki.rsa.PublicKey, identity = DEFAULT_ADB_IDENTITY,
): Uint8Array<ArrayBuffer> {
  return encodePayloadFromStruct(computeAndroidPubkeyStruct(rsaPublicKey), identity);
}

function buildKeyPairResult(
  privateKey: forge.pki.rsa.PrivateKey, publicKey: forge.pki.rsa.PublicKey, identity: string,
): AdbKeyPair {
  const structBytes = computeAndroidPubkeyStruct(publicKey);
  const md5 = new StreamingMd5();
  md5.update(structBytes);
  const fingerprint = md5.digestHex().toUpperCase().replace(/(..)(?=.)/g, "$1:");
  return {
    privateKeyPem: forge.pki.privateKeyToPem(privateKey),
    publicKeyPayload: encodePayloadFromStruct(structBytes, identity),
    fingerprint,
  };
}

function createCsprngAdapter(): ForgeRsaPrng {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== "function") {
    throw new Error("Web Crypto CSPRNG (crypto.getRandomValues) is unavailable");
  }
  return {
    getBytesSync(count: number): string {
      if (!Number.isInteger(count) || count < 0) {
        throw new Error(`Invalid random byte count: ${count}`);
      }
      let out = "";
      for (let remaining = count; remaining > 0; remaining -= MAX_RANDOM_CHUNK_BYTES) {
        const chunk = new Uint8Array(Math.min(remaining, MAX_RANDOM_CHUNK_BYTES));
        cryptoApi.getRandomValues(chunk);
        for (let i = 0; i < chunk.length; i += 1) {
          out += String.fromCharCode(chunk[i]);
        }
      }
      return out;
    },
  };
}

async function generateKeyPairStepped(): Promise<forge.pki.rsa.KeyPair> {
  const rsaSteppable = forge.pki.rsa as unknown as Partial<ForgeRsaSteppable>;
  if (
    typeof rsaSteppable.createKeyPairGenerationState !== "function" ||
    typeof rsaSteppable.stepKeyPairGenerationState !== "function"
  ) {
    throw new Error("RSA stepped key generation is unavailable");
  }
  const state = rsaSteppable.createKeyPairGenerationState(
    RSA_MODULUS_BITS, RSA_PUBLIC_EXPONENT, { prng: createCsprngAdapter() },
  );
  while (!rsaSteppable.stepKeyPairGenerationState(state, KEYGEN_STEP_BUDGET_MS)) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
  if (state.keys === null) {
    throw new Error("RSA key pair generation did not produce keys");
  }
  return state.keys;
}

export async function generateAdbKeyPair(identity = DEFAULT_ADB_IDENTITY): Promise<AdbKeyPair> {
  validateIdentity(identity);
  const subtle = globalThis.crypto?.subtle;
  if (typeof subtle?.generateKey === "function" && typeof subtle.exportKey === "function") {
    const pair = await subtle.generateKey({
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: RSA_MODULUS_BITS,
      publicExponent: RSA_PUBLIC_EXPONENT_BYTES,
      hash: "SHA-256",
    }, true, ["sign", "verify"]);
    const pkcs8Der = new Uint8Array(await subtle.exportKey("pkcs8", pair.privateKey));
    const privateKeyPem = forge.pem.encode({
      type: "PRIVATE KEY",
      body: forge.util.binary.raw.encode(pkcs8Der),
    });
    return restoreAdbKeyPair(privateKeyPem, identity);
  }
  const generated = await generateKeyPairStepped();
  validatePrivateKey(generated.privateKey);
  return buildKeyPairResult(generated.privateKey, generated.publicKey, identity);
}

export function restoreAdbKeyPair(
  privateKeyPem: string, identity = DEFAULT_ADB_IDENTITY,
): AdbKeyPair {
  validateIdentity(identity);
  const pk = parseAndValidatePrivateKey(privateKeyPem);
  return buildKeyPairResult(pk, forge.pki.rsa.setPublicKey(pk.n, pk.e), identity);
}

function buildPkcs1v15Sha1Block(token: Uint8Array): Uint8Array<ArrayBuffer> {
  if (token.byteLength !== ADB_TOKEN_BYTES) {
    throw new Error(`Invalid ADB auth token length: ${token.byteLength}`);
  }
  const prefixOffset = RSA_MODULUS_BYTES - SHA1_DIGEST_INFO_PREFIX.byteLength - token.byteLength;
  const separatorOffset = prefixOffset - 1;
  const block = new Uint8Array(new ArrayBuffer(RSA_MODULUS_BYTES));
  block[0] = PKCS1_ZERO_BYTE;
  block[1] = PKCS1_BLOCK_TYPE_SIGN;
  block.fill(PKCS1_PADDING_BYTE, PKCS1_PADDING_START, separatorOffset);
  block[separatorOffset] = PKCS1_ZERO_BYTE;
  block.set(SHA1_DIGEST_INFO_PREFIX, prefixOffset);
  block.set(token, prefixOffset + SHA1_DIGEST_INFO_PREFIX.byteLength);
  return block;
}

export function signAdbToken(privateKeyPem: string, token: Uint8Array): Uint8Array<ArrayBuffer> {
  const privateKey = parseAndValidatePrivateKey(privateKeyPem);
  const emRaw = forge.util.binary.raw.encode(buildPkcs1v15Sha1Block(token));
  return rawStringToFixedBytes(privateKey.decrypt(emRaw, "RAW"), RSA_MODULUS_BYTES);
}
