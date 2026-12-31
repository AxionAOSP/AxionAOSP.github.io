// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { getResearchDocBySlug, getResearchDocs } from "./research";

const API_URL = "https://api.github.com/repos/AxionAOSP/Axion_research_docs/contents";
const RAW_BASE = "https://raw.githubusercontent.com/AxionAOSP/Axion_research_docs/main";

let originalFetch: typeof globalThis.fetch;
let originalConsoleError: typeof console.error;

function installFetch(
  handler: (input: string) => Response | Promise<Response>
): string[] {
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen.push(url);
    return handler(url);
  }) as typeof globalThis.fetch;
  return seen;
}

describe("research loader", () => {
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalConsoleError = console.error;
    console.error = () => {};
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  });

  it("filters malformed entries, non-markdown files, dirs, and README", async () => {
    const docBody = [
      "# Memory Tuning",
      "```sh",
      "ignored code line",
      "```",
      "Measures **page** cache and [scheduler](https://example.com) latency.",
    ].join("\n");
    const seen = installFetch((url) => {
      if (url === API_URL) {
        return new Response(JSON.stringify([
          null,
          "bad",
          { type: "file" },
          { type: "file", name: 42 },
          { type: "dir", name: "notes.md" },
          { type: "file", name: "README.md" },
          { type: "file", name: "readme.md" },
          { type: "file", name: "index.txt" },
          { type: "file", name: "memory_tuning.md" },
          { type: "file", name: "missing_doc.md" },
        ]), { status: 200 });
      }
      if (url === `${RAW_BASE}/memory_tuning.md`) {
        return new Response(docBody, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const docs = await getResearchDocs();
    assert.deepEqual(seen, [
      API_URL,
      `${RAW_BASE}/memory_tuning.md`,
      `${RAW_BASE}/missing_doc.md`,
    ]);
    assert.deepEqual(docs, [{
      slug: "memory_tuning",
      title: "Memory Tuning",
      tagline: "Measures page cache and scheduler latency.",
      readTime: "1 min read",
      fileName: "memory_tuning.md",
    }]);
  });

  it("returns empty list on non-array JSON, HTTP error, and fetch rejection", async () => {
    installFetch(() => new Response(JSON.stringify({ message: "unexpected" }), { status: 200 }));
    assert.deepEqual(await getResearchDocs(), []);

    installFetch(() => new Response("server error", { status: 500, statusText: "Error" }));
    assert.deepEqual(await getResearchDocs(), []);

    installFetch(() => Promise.reject(new Error("offline")));
    assert.deepEqual(await getResearchDocs(), []);
  });

  it("parses slug fallback title, default tagline, and truncation", async () => {
    const fallbackBody = ["```", "only code", "```"].join("\n");
    const longLine = "word ".repeat(40).trim();
    installFetch((url) => {
      if (url === `${RAW_BASE}/schedulerNotes_v2.md`) {
        return new Response(fallbackBody, { status: 200 });
      }
      if (url === `${RAW_BASE}/long_doc.md`) {
        return new Response(`# Long Doc\n\n${longLine}`, { status: 200 });
      }
      return new Response("missing", { status: 404 });
    });

    const fallback = await getResearchDocBySlug("schedulerNotes_v2");
    assert.equal(fallback?.title, "scheduler Notes v2");
    assert.equal(
      fallback?.tagline,
      "Technical research and engineering documentation regarding scheduler Notes v2."
    );
    assert.equal(fallback?.content, fallbackBody);

    const longDoc = await getResearchDocBySlug("long_doc");
    assert.equal(longDoc?.tagline.length, 150);
    assert.equal(longDoc?.tagline.endsWith("..."), true);
    assert.equal(longDoc?.readTime, "1 min read");
  });

  it("returns null when slug fetch returns non-OK or rejects", async () => {
    installFetch(() => new Response("missing", { status: 404 }));
    assert.equal(await getResearchDocBySlug("missing"), null);

    installFetch(() => Promise.reject(new Error("timeout")));
    assert.equal(await getResearchDocBySlug("missing"), null);
  });
});
