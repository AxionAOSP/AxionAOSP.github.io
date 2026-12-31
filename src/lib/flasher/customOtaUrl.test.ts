// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fetchOtaJson,
  parseCustomOtaJson,
  validateHttpsOtaUrl,
} from "./customOtaUrl";

const ENCODER = new TextEncoder();
const OTA_URL = "https://example.org/ota/cheetah.json";
const FIRMWARE_URL = "https://staging.example.org/fw.zip";
const BASE_RELEASE = {
  datetime: 1700000000,
  filename: "axion-cheetah.zip",
  id: "rel-1",
  romtype: "OFFICIAL",
  size: 1024,
  url: "https://example.org/axion-cheetah.zip",
  version: "2.0",
};

interface StreamFixture {
  response: Response;
  isCanceled: () => boolean;
}

interface DeltaCase {
  input: unknown;
  expected: boolean | undefined;
}

interface ErrorFixture {
  fixture: StreamFixture;
  pattern: RegExp;
}

function createStreamResponse(
  chunks: Uint8Array[],
  init: ResponseInit,
  responseUrl = OTA_URL,
): StreamFixture {
  let canceled = false;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        const chunk = chunks[index];
        index += 1;
        controller.enqueue(chunk);
        return;
      }
      controller.close();
    },
    cancel() {
      canceled = true;
    },
  });
  const response = new Response(stream, init);
  Object.defineProperty(response, "url", { value: responseUrl });
  return {
    response,
    isCanceled: () => canceled,
  };
}

async function withMockFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  run: () => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe("validateHttpsOtaUrl", () => {
  it("normalizes valid HTTPS URLs and accepts loopback HTTPS", () => {
    const trimmedResult = validateHttpsOtaUrl("  HTTPS://EXAMPLE.ORG/ota/cheetah.json ");
    assert.equal(trimmedResult.url, "https://example.org/ota/cheetah.json");
    assert.equal(trimmedResult.error, undefined);

    const loopbackResult = validateHttpsOtaUrl("https://127.0.0.1/ota.json");
    assert.equal(loopbackResult.url, "https://127.0.0.1/ota.json");
    assert.equal(loopbackResult.error, undefined);
  });

  it("rejects empty strings, bad schemes, private HTTP hosts, and user-info", () => {
    assert.match(validateHttpsOtaUrl("").error ?? "", /Enter a valid HTTPS/);
    assert.match(validateHttpsOtaUrl("   ").error ?? "", /Enter a valid HTTPS/);
    assert.match(validateHttpsOtaUrl("http://127.0.0.1/ota.json").error ?? "", /Only HTTPS/);
    assert.match(
      validateHttpsOtaUrl("http://cdn.axionos.org/ota.json").error ?? "",
      /Only HTTPS/,
    );
    assert.match(validateHttpsOtaUrl("javascript:alert(1)").error ?? "", /Only HTTPS/);
    assert.match(validateHttpsOtaUrl("ftp://example.org/ota.json").error ?? "", /Only HTTPS/);
    assert.match(
      validateHttpsOtaUrl("/relative/ota.json").error ?? "",
      /Enter a valid HTTPS/,
    );
    assert.match(
      validateHttpsOtaUrl("https://user:pass@example.org/ota.json").error ?? "",
      /credentials/,
    );
    assert.match(
      validateHttpsOtaUrl("https://user@example.org/ota.json").error ?? "",
      /credentials/,
    );
  });

  it("rejects control characters and URLs exceeding length limits", () => {
    const controlResult = validateHttpsOtaUrl("https://example.org/ota\x00.json");
    assert.equal(controlResult.url, undefined);
    assert.ok(Boolean(controlResult.error));

    const longUrl = "https://example.org/" + "a".repeat(2030);
    const longResult = validateHttpsOtaUrl(longUrl);
    assert.equal(longResult.url, undefined);
    assert.ok(Boolean(longResult.error));
  });
});

describe("parseCustomOtaJson", () => {
  it("parses valid single objects and applies field defaults", () => {
    const parsed = parseCustomOtaJson({
      filename: "no-date.zip",
      size: 2048.9,
      url: "https://example.org/no-date.zip",
      version: "2.1",
    });
    assert.notEqual(parsed, null);
    assert.equal(parsed?.datetime, 0);
    assert.equal(parsed?.id, "");
    assert.equal(parsed?.romtype, "CUSTOM");
    assert.equal(parsed?.size, 2048);
  });

  it("rejects invalid shapes, inherited fields, and unsafe bounds", () => {
    assert.equal(parseCustomOtaJson(null), null);
    assert.equal(parseCustomOtaJson([]), null);
    assert.equal(parseCustomOtaJson("text"), null);
    assert.equal(parseCustomOtaJson(Object.create(BASE_RELEASE)), null);
    assert.equal(parseCustomOtaJson({ ...BASE_RELEASE, filename: "." }), null);
    assert.equal(parseCustomOtaJson({ ...BASE_RELEASE, filename: " . " }), null);
    assert.equal(parseCustomOtaJson({ ...BASE_RELEASE, filename: "../escape.zip" }), null);
    assert.equal(parseCustomOtaJson({ ...BASE_RELEASE, filename: "a%2eb.zip" }), null);
    assert.equal(
      parseCustomOtaJson({ ...BASE_RELEASE, filename: "a".repeat(509) + ".zip" }),
      null,
    );
    assert.equal(parseCustomOtaJson({ ...BASE_RELEASE, version: "v".repeat(2049) }), null);
    assert.equal(parseCustomOtaJson({ ...BASE_RELEASE, url: "http://example.org/a.zip" }), null);
    assert.equal(parseCustomOtaJson({ ...BASE_RELEASE, size: 0 }), null);
    assert.equal(parseCustomOtaJson({ ...BASE_RELEASE, size: Number.NaN }), null);
    assert.equal(parseCustomOtaJson({ ...BASE_RELEASE, size: 1e30 }), null);
    assert.equal(
      parseCustomOtaJson({ ...BASE_RELEASE, size: Number.MAX_SAFE_INTEGER + 1 }),
      null,
    );

    const unsafeOptionalNums = parseCustomOtaJson({
      ...BASE_RELEASE,
      datetime: 1e30,
      delta_url: "https://example.org/delta.zip",
      delta_size: 1e30,
      firmware_url: FIRMWARE_URL,
      firmware_size: 1e30,
    });
    assert.equal(unsafeOptionalNums?.datetime, 0);
    assert.equal(unsafeOptionalNums?.delta_size, undefined);
    assert.equal(unsafeOptionalNums?.firmware_size, undefined);

    const boundaryValid = parseCustomOtaJson({
      ...BASE_RELEASE,
      filename: "a".repeat(508) + ".zip",
      size: Number.MAX_SAFE_INTEGER,
      version: "v".repeat(2048),
    });
    assert.notEqual(boundaryValid, null);
    assert.equal(boundaryValid?.size, Number.MAX_SAFE_INTEGER);
  });

  it("picks the newest valid response entry and sanitizes partitions", () => {
    const rawPartitions = [
      "BOOT",
      "vendor_boot",
      "modem-a",
      "__proto__",
      "constructor",
      "prototype",
      "../boot",
      "a/b",
      "boot;id",
      "bad part",
      "x".repeat(49),
      42,
    ];
    const parsed = parseCustomOtaJson({
      response: [
        { ...BASE_RELEASE, datetime: 100, filename: "old.zip" },
        { ...BASE_RELEASE, datetime: 200, filename: "alpha.zip" },
        { ...BASE_RELEASE, datetime: 200, filename: "zeta.zip" },
        { ...BASE_RELEASE, datetime: 300, filename: "../escape.zip" },
        { ...BASE_RELEASE, datetime: 400, url: "http://plain.example/rom.zip" },
      ],
    });
    assert.equal(parsed?.datetime, 200);
    assert.equal(parsed?.filename, "zeta.zip");

    const codeUnitTie = parseCustomOtaJson({
      response: [
        { ...BASE_RELEASE, datetime: 200, filename: "Zeta.zip" },
        { ...BASE_RELEASE, datetime: 200, filename: "alpha.zip" },
      ],
    });
    assert.equal(codeUnitTie?.filename, "alpha.zip");

    assert.equal(parseCustomOtaJson({ response: [] }), null);

    const withPartitions = parseCustomOtaJson({
      ...BASE_RELEASE,
      delta_url: "http://example.org/delta.zip",
      firmware_url: FIRMWARE_URL,
      firmware_partitions: rawPartitions,
    });
    assert.equal(withPartitions?.delta_url, undefined);
    assert.deepEqual(withPartitions?.firmware_partitions, ["boot", "vendor_boot", "modem-a"]);

    const droppedPartitions = parseCustomOtaJson({
      ...BASE_RELEASE,
      firmware_url: FIRMWARE_URL,
      firmware_partitions: ["__proto__", "../bad"],
    });
    assert.equal(droppedPartitions?.firmware_partitions, undefined);
  });

  it("parses boolean, numeric 0/1, and true/false firmware_is_delta values", () => {
    const cases: DeltaCase[] = [
      { input: true, expected: true },
      { input: 1, expected: true },
      { input: "true", expected: true },
      { input: " TRUE ", expected: true },
      { input: false, expected: false },
      { input: 0, expected: false },
      { input: "false", expected: false },
      { input: "FALSE", expected: false },
      { input: " False ", expected: false },
      { input: "0", expected: undefined },
      { input: "1", expected: undefined },
      { input: "", expected: undefined },
      { input: {}, expected: undefined },
      { input: "yes", expected: undefined },
      { input: 2, expected: undefined },
      { input: null, expected: undefined },
      { input: undefined, expected: undefined },
    ];
    for (const item of cases) {
      const parsed = parseCustomOtaJson({
        ...BASE_RELEASE,
        firmware_url: FIRMWARE_URL,
        firmware_is_delta: item.input,
      });
      assert.equal(
        parsed?.firmware_is_delta,
        item.expected,
        `unexpected result for ${JSON.stringify(item.input)}`,
      );
    }
  });
});

describe("fetchOtaJson", () => {
  it("fetches valid JSON with credentials omitted", async () => {
    let seenCredentials: RequestCredentials | undefined;
    await withMockFetch(
      async (_input, init) => {
        seenCredentials = init?.credentials;
        return new Response(JSON.stringify(BASE_RELEASE), { status: 200 });
      },
      async () => {
        const result = await fetchOtaJson(OTA_URL, new AbortController().signal);
        assert.equal(result.error, undefined);
        assert.equal(result.release?.filename, BASE_RELEASE.filename);
        assert.equal(seenCredentials, "omit");
      },
    );
  });

  it("short-circuits invalid URLs and pre-aborted signals without fetching", async () => {
    let fetchCalls = 0;
    await withMockFetch(
      async () => {
        fetchCalls += 1;
        return new Response("{}", { status: 200 });
      },
      async () => {
        const httpResult = await fetchOtaJson("http://x.org/a", new AbortController().signal);
        assert.match(httpResult.error ?? "", /Only HTTPS/);

        const credResult = await fetchOtaJson(
          "https://user:pass@x.org/a",
          new AbortController().signal,
        );
        assert.match(credResult.error ?? "", /credentials/);

        const controller = new AbortController();
        controller.abort();
        const abortedResult = await fetchOtaJson(OTA_URL, controller.signal);
        assert.equal(abortedResult.error, "Request aborted.");
      },
    );
    assert.equal(fetchCalls, 0);
  });

  it("rejects bad redirects, non-OK statuses, and oversized bodies", async () => {
    const okBytes = ENCODER.encode("{}");
    const largeChunk = new Uint8Array(600_000).fill(65);
    const fixtures: ErrorFixture[] = [
      {
        fixture: createStreamResponse([okBytes], { status: 200 }, "http://127.0.0.1/ota.json"),
        pattern: /Only HTTPS/,
      },
      {
        fixture: createStreamResponse(
          [okBytes],
          { status: 200 },
          "https://u:p@example.org/ota.json",
        ),
        pattern: /credentials/,
      },
      {
        fixture: createStreamResponse([okBytes], { status: 404 }),
        pattern: /HTTP 404/,
      },
      {
        fixture: createStreamResponse([okBytes], {
          status: 200,
          headers: { "content-length": "1048577" },
        }),
        pattern: /size limit/,
      },
      {
        fixture: createStreamResponse([largeChunk, largeChunk, largeChunk], { status: 200 }),
        pattern: /size limit/,
      },
    ];
    for (const entry of fixtures) {
      await withMockFetch(
        async () => entry.fixture.response,
        async () => {
          const result = await fetchOtaJson(OTA_URL, new AbortController().signal);
          assert.match(result.error ?? "", entry.pattern);
          assert.equal(entry.fixture.isCanceled(), true);
        },
      );
    }
  });

  it("handles invalid JSON, missing fields, and oversized non-stream bodies", async () => {
    await withMockFetch(
      async () => new Response("{not-json", { status: 200 }),
      async () => {
        const result = await fetchOtaJson(OTA_URL, new AbortController().signal);
        assert.equal(result.release, undefined);
        assert.ok(Boolean(result.error));
      },
    );

    await withMockFetch(
      async () => new Response("{}", { status: 200 }),
      async () => {
        const result = await fetchOtaJson(OTA_URL, new AbortController().signal);
        assert.match(result.error ?? "", /filename, an HTTPS url, version, and size/);
      },
    );

    await withMockFetch(
      async () => {
        const response = new Response(null, { status: 200 });
        Object.defineProperty(response, "body", { value: null });
        response.text = async () => "x".repeat(1_048_577);
        return response;
      },
      async () => {
        const result = await fetchOtaJson(OTA_URL, new AbortController().signal);
        assert.match(result.error ?? "", /size limit/);
      },
    );
  });

  it("aborts slow requests on timeout and external abort", async () => {
    let sawTimeoutAbort = false;
    await withMockFetch(
      async (_input, init) => {
        const deferred = Promise.withResolvers<Response>();
        init?.signal?.addEventListener(
          "abort",
          () => {
            sawTimeoutAbort = true;
            deferred.reject(new Error("aborted"));
          },
          { once: true },
        );
        return deferred.promise;
      },
      async () => {
        const result = await fetchOtaJson(OTA_URL, new AbortController().signal, 15);
        assert.match(result.error ?? "", /Timed out/);
        assert.equal(sawTimeoutAbort, true);
      },
    );

    const controller = new AbortController();
    let streamCanceled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        return Promise.withResolvers<void>().promise;
      },
      cancel() {
        streamCanceled = true;
      },
    });
    const response = new Response(stream, { status: 200 });
    Object.defineProperty(response, "url", { value: OTA_URL });

    await withMockFetch(
      async () => response,
      async () => {
        const pending = fetchOtaJson(OTA_URL, controller.signal, 5000);
        queueMicrotask(() => controller.abort());
        const result = await pending;
        assert.equal(result.error, "Request aborted.");
        assert.equal(streamCanceled, true);
      },
    );
  });

  it("returns Request aborted when aborted while fetch is pending", async () => {
    const failures = [
      new DOMException("The operation was aborted.", "AbortError"),
      "non-error abort reason",
    ];
    for (const reason of failures) {
      const controller = new AbortController();
      let sawFetchAbort = false;
      await withMockFetch(
        async (_input, init) => {
          const deferred = Promise.withResolvers<Response>();
          init?.signal?.addEventListener(
            "abort",
            () => {
              sawFetchAbort = true;
              deferred.reject(reason);
            },
            { once: true },
          );
          return deferred.promise;
        },
        async () => {
          const pending = fetchOtaJson(OTA_URL, controller.signal, 5000);
          queueMicrotask(() => controller.abort());
          const result = await pending;
          assert.equal(result.error, "Request aborted.");
          assert.equal(sawFetchAbort, true);
        },
      );
    }
  });
});
