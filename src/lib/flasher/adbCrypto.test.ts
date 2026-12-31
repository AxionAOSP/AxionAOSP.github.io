// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import {
  constants, createHash, createPrivateKey, createPublicKey, createVerify, publicDecrypt,
} from "node:crypto";
import { afterEach, describe, it } from "node:test";
import forge from "node-forge";
import {
  type AdbKeyPair, encodeAndroidPublicKey, generateAdbKeyPair, restoreAdbKeyPair, signAdbToken,
} from "./adbCrypto";

const ONE = BigInt(1);
const ZERO = BigInt(0);
const EIGHT = BigInt(8);
const UINT32_MASK = BigInt(0xffffffff);
const RR_SHIFT_BITS = BigInt(4096);
const BIG_ZERO = forge.jsbn.BigInteger.ZERO;
const BIG_ONE = forge.jsbn.BigInteger.ONE;
const EXPECTED_STRUCT_BYTES = 524;
const EXPECTED_MODULUS_WORDS = 64;
const EXPECTED_MODULUS_BYTES = 256;
const EXPECTED_EXPONENT = 65537;
const EXPECTED_TOKEN_BYTES = 20;
const MAX_ADB_PAYLOAD_BYTES = 4096;
const MAX_IDENTITY_UTF8_BYTES = MAX_ADB_PAYLOAD_BYTES - 702;

const EXPECTED_SHA1_DIGEST_INFO_PREFIX = new Uint8Array([
  0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e,
  0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14,
]);

const TEST_IDENTITY = "tester@axionos.org";
const textDecoder = new TextDecoder("utf-8");

interface TestFixture {
  keyPair: AdbKeyPair;
  privateKey: forge.pki.rsa.PrivateKey;
  publicKey: forge.pki.rsa.PublicKey;
  publicKeyPem: string;
  pkcs8Pem: string;
}

let cachedFixture: TestFixture | null = null;

async function getFixture(): Promise<TestFixture> {
  if (cachedFixture === null) {
    const keyPair = await generateAdbKeyPair(TEST_IDENTITY);
    const privateKey = forge.pki.privateKeyFromPem(keyPair.privateKeyPem);
    const publicKey = forge.pki.rsa.setPublicKey(privateKey.n, privateKey.e);
    const publicKeyPem = forge.pki.publicKeyToPem(publicKey);
    const pkcs8Pem = createPrivateKey(keyPair.privateKeyPem)
      .export({ type: "pkcs8", format: "pem" }).toString();
    cachedFixture = { keyPair, privateKey, publicKey, publicKeyPem, pkcs8Pem };
  }
  return cachedFixture;
}

function bytesLeToBigInt(bytes: Uint8Array): bigint {
  let result = ZERO;
  for (let i = bytes.length - 1; i >= 0; i -= 1) {
    result = (result << EIGHT) | BigInt(bytes[i]);
  }
  return result;
}

type RsaField = "n" | "e" | "d" | "p" | "q" | "dP" | "dQ" | "qInv";

function decodeStruct(payload: Uint8Array): Uint8Array {
  const text = textDecoder.decode(payload);
  return forge.util.binary.base64.decode(text.slice(0, text.indexOf(" ")));
}

function makeMutatedPem(
  base: forge.pki.rsa.PrivateKey, overrides: Partial<Record<RsaField, forge.jsbn.BigInteger>>,
): string {
  return forge.pki.privateKeyToPem(forge.pki.rsa.setPrivateKey(
    overrides.n ?? base.n, overrides.e ?? base.e, overrides.d ?? base.d,
    overrides.p ?? base.p, overrides.q ?? base.q,
    overrides.dP ?? base.dP, overrides.dQ ?? base.dQ, overrides.qInv ?? base.qInv,
  ));
}

describe("adbCrypto Android RSA-2048 mincrypt auth", () => {
  it("encodes 524-byte RSAPublicKey with MD5 fingerprint and Montgomery params", async () => {
    const { keyPair, privateKey, publicKey } = await getFixture();
    assert.match(keyPair.fingerprint, /^([0-9A-F]{2}:){15}[0-9A-F]{2}$/);
    assert.equal(keyPair.publicKeyPayload.buffer instanceof ArrayBuffer, true);
    assert.ok(textDecoder.decode(keyPair.publicKeyPayload).endsWith(` ${TEST_IDENTITY}\0`));
    const structBytes = decodeStruct(keyPair.publicKeyPayload);
    assert.equal(structBytes.byteLength, EXPECTED_STRUCT_BYTES);
    const expectedFp = createHash("md5")
      .update(structBytes).digest("hex").toUpperCase().replace(/(..)(?=.)/g, "$1:");
    assert.equal(keyPair.fingerprint, expectedFp);
    const view = new DataView(structBytes.buffer, structBytes.byteOffset, structBytes.byteLength);
    assert.equal(view.getUint32(0, true), EXPECTED_MODULUS_WORDS);
    const n0inv = view.getUint32(4, true);
    const nBig = bytesLeToBigInt(structBytes.subarray(8, 264));
    const rrBig = bytesLeToBigInt(structBytes.subarray(264, 520));
    assert.equal(view.getUint32(520, true), EXPECTED_EXPONENT);
    assert.equal(nBig, BigInt(`0x${privateKey.n.toString(16)}`));
    assert.equal((BigInt(n0inv) * (nBig & UINT32_MASK)) & UINT32_MASK, UINT32_MASK);
    assert.equal(rrBig, (ONE << RR_SHIFT_BITS) % nBig);
    const directEncoded = encodeAndroidPublicKey(publicKey, TEST_IDENTITY);
    assert.deepEqual(directEncoded, keyPair.publicKeyPayload);
    assert.equal(directEncoded.buffer instanceof ArrayBuffer, true);
  });

  it("restores PKCS#1 and PKCS#8 keys and rejects public, encrypted, and bad PEMs", async () => {
    const { keyPair, privateKey, publicKeyPem, pkcs8Pem } = await getFixture();
    assert.equal(pkcs8Pem.includes("BEGIN PRIVATE KEY"), true);
    for (const validPem of [keyPair.privateKeyPem, pkcs8Pem]) {
      const restored = restoreAdbKeyPair(validPem, TEST_IDENTITY);
      assert.deepEqual(restored.publicKeyPayload, keyPair.publicKeyPayload);
      assert.equal(restored.fingerprint, keyPair.fingerprint);
    }
    const defaultText = textDecoder.decode(restoreAdbKeyPair(pkcs8Pem).publicKeyPayload);
    assert.equal(defaultText.endsWith(" webflasher@axionos.org\0"), true);
    const encryptedPkcs8 = createPrivateKey(keyPair.privateKeyPem)
      .export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "secret" })
      .toString();
    const encryptedPkcs1 = forge.pki.encryptRsaPrivateKey(privateKey, "secret");
    const three = new forge.jsbn.BigInteger("3", 10);
    const rawQ = privateKey.n.divide(three);
    const unbalQ = (rawQ.intValue() & 1) === 0 ? rawQ.subtract(BIG_ONE) : rawQ;
    const badOverrides: Array<Partial<Record<RsaField, forge.jsbn.BigInteger>>> = [
      { d: BIG_ZERO }, { d: BIG_ONE }, { d: privateKey.n },
      { d: privateKey.d.subtract(BIG_ONE),
        dP: privateKey.dP.subtract(BIG_ONE), dQ: privateKey.dQ.subtract(BIG_ONE) },
      { dP: BIG_ZERO }, { dP: BIG_ONE }, { dP: privateKey.p.subtract(BIG_ONE) },
      { dQ: BIG_ONE }, { dQ: privateKey.q.subtract(BIG_ONE) }, { qInv: BIG_ONE },
      { qInv: privateKey.p }, { n: privateKey.n.subtract(BIG_ONE) },
      { n: three.multiply(unbalQ), p: three, q: unbalQ },
      { n: privateKey.p.multiply(privateKey.p), q: privateKey.p },
      { e: new forge.jsbn.BigInteger("17", 10) },
    ];
    const badPems = [
      "", "not-a-valid-pem", publicKeyPem, encryptedPkcs8, encryptedPkcs1,
      ...badOverrides.map((overrides) => makeMutatedPem(privateKey, overrides)),
    ];
    const token = new Uint8Array(EXPECTED_TOKEN_BYTES);
    for (const badPem of badPems) {
      assert.throws(() => restoreAdbKeyPair(badPem, TEST_IDENTITY));
      assert.throws(() => signAdbToken(badPem, token));
    }
  });

  it("signs 20-byte ADB tokens from PKCS#1 and PKCS#8 PEMs verified by Node crypto", async () => {
    const { keyPair, publicKeyPem, pkcs8Pem } = await getFixture();
    const message = Buffer.from("axion-adb-auth-token-challenge");
    const token = new Uint8Array(createHash("sha1").update(message).digest());
    assert.equal(token.byteLength, EXPECTED_TOKEN_BYTES);
    const expectedEm = new Uint8Array(EXPECTED_MODULUS_BYTES);
    expectedEm[1] = 0x01;
    expectedEm.fill(0xff, 2, 220);
    expectedEm.set(EXPECTED_SHA1_DIGEST_INFO_PREFIX, 221);
    expectedEm.set(token, 236);
    for (const pem of [keyPair.privateKeyPem, pkcs8Pem]) {
      const signature = signAdbToken(pem, token);
      assert.equal(signature.byteLength, EXPECTED_MODULUS_BYTES);
      assert.equal(signature.buffer instanceof ArrayBuffer, true);
      assert.equal(createVerify("RSA-SHA1").update(message).verify(publicKeyPem, signature), true);
      assert.deepEqual(
        publicDecrypt({ key: publicKeyPem, padding: constants.RSA_PKCS1_PADDING }, signature),
        Buffer.concat([EXPECTED_SHA1_DIGEST_INFO_PREFIX, token]),
      );
      const rawBlock = publicDecrypt(
        { key: publicKeyPem, padding: constants.RSA_NO_PADDING }, signature,
      );
      assert.deepEqual(new Uint8Array(rawBlock), expectedEm);
    }
  });

  it("rejects bad tokens, key sizes, negative or unsupported exponents, and moduli", async () => {
    const { keyPair, privateKey } = await getFixture();
    const token = new Uint8Array(EXPECTED_TOKEN_BYTES);
    assert.throws(() => signAdbToken(keyPair.privateKeyPem, new Uint8Array(19)));
    assert.throws(() => signAdbToken(keyPair.privateKeyPem, new Uint8Array(21)));
    const rsa1024 = forge.pki.rsa.generateKeyPair({ bits: 1024, e: EXPECTED_EXPONENT });
    const rsa1024Pem = forge.pki.privateKeyToPem(rsa1024.privateKey);
    assert.throws(() => encodeAndroidPublicKey(rsa1024.publicKey, TEST_IDENTITY));
    assert.throws(() => restoreAdbKeyPair(rsa1024Pem, TEST_IDENTITY));
    assert.throws(() => signAdbToken(rsa1024Pem, token));
    for (const expText of ["17", "0", "-4294901759", "-4294967293"]) {
      const badExp = new forge.jsbn.BigInteger(expText, 10);
      const badKey = forge.pki.rsa.setPublicKey(privateKey.n, badExp);
      assert.throws(() => encodeAndroidPublicKey(badKey, TEST_IDENTITY));
    }
    for (const badMod of [privateKey.n.negate(), privateKey.n.subtract(BIG_ONE)]) {
      const badKey = forge.pki.rsa.setPublicKey(badMod, privateKey.e);
      assert.throws(() => encodeAndroidPublicKey(badKey, TEST_IDENTITY));
    }
    const expThree = forge.pki.rsa.setPublicKey(privateKey.n, new forge.jsbn.BigInteger("3", 10));
    const s3 = decodeStruct(encodeAndroidPublicKey(expThree, TEST_IDENTITY));
    assert.equal(new DataView(s3.buffer, s3.byteOffset, s3.byteLength).getUint32(520, true), 3);
  });

  it("rejects whitespace, control chars, and identities above the 4096-byte cap", async () => {
    const { keyPair, publicKey } = await getFixture();
    const invalidIds = [
      "", "   ", " leading", "trailing ", "has space", "has\ttab", "has\0nul", "has\nlf",
      "has\rcr", "has\x1fctrl", "has\x7fdel", "a".repeat(MAX_IDENTITY_UTF8_BYTES + 1),
      "é".repeat(Math.floor(MAX_IDENTITY_UTF8_BYTES / 2) + 1),
    ];
    for (const badId of invalidIds) {
      assert.throws(() => encodeAndroidPublicKey(publicKey, badId));
      assert.throws(() => restoreAdbKeyPair(keyPair.privateKeyPem, badId));
      await assert.rejects(() => generateAdbKeyPair(badId));
    }
    const maxPayload = encodeAndroidPublicKey(publicKey, "a".repeat(MAX_IDENTITY_UTF8_BYTES));
    assert.equal(maxPayload.byteLength, MAX_ADB_PAYLOAD_BYTES);
  });

  let restoreCrypto: (() => void) | null = null;
  afterEach(() => {
    restoreCrypto?.();
    restoreCrypto = null;
  });

  it("uses CSPRNG in stepped fallback without subtle and fails closed without crypto",
    { timeout: 60000 },
    async () => {
      const origDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
      const origCrypto = globalThis.crypto;
      let csprngCalls = 0;
      restoreCrypto = () => {
        if (origDesc !== undefined) {
          Object.defineProperty(globalThis, "crypto", origDesc);
        } else {
          Reflect.deleteProperty(globalThis, "crypto");
        }
      };
      const stubCrypto = (value: unknown) => {
        Object.defineProperty(globalThis, "crypto", {
          value, configurable: true, writable: true,
        });
      };
      let fallbackKey: AdbKeyPair;
      try {
        stubCrypto({
          getRandomValues(array: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
            csprngCalls += 1;
            return origCrypto.getRandomValues(array);
          },
        });
        fallbackKey = await generateAdbKeyPair(TEST_IDENTITY);
        stubCrypto(undefined);
        await assert.rejects(() => generateAdbKeyPair(TEST_IDENTITY), /getRandomValues/);
      } finally {
        restoreCrypto?.();
        restoreCrypto = null;
      }
      assert.ok(csprngCalls > 0);
      assert.match(fallbackKey.fingerprint, /^([0-9A-F]{2}:){15}[0-9A-F]{2}$/);
      const msg = Buffer.from("axion-adb-stepped-fallback");
      const sig = signAdbToken(fallbackKey.privateKeyPem, createHash("sha1").update(msg).digest());
      assert.equal(sig.byteLength, EXPECTED_MODULUS_BYTES);
      const verifyKey = createPublicKey(fallbackKey.privateKeyPem);
      assert.equal(createVerify("RSA-SHA1").update(msg).verify(verifyKey, sig), true);
    },
  );
});
