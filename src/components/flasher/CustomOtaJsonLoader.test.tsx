// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { FlashMode, OtaReleaseEntry } from "@/lib/flasher/types";
import { CustomOtaJsonLoader, type CustomOtaJsonLoaderProps } from "./CustomOtaJsonLoader";
import {
  asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct, TestEvent, type TestNode,
} from "./domTestHarness";

const OTA_URL = "https://staging.example.org/ota/cheetah.json";
const ENCODER = new TextEncoder();
const noop = () => undefined;

const RELEASE: OtaReleaseEntry = {
  datetime: 1764100000,
  filename: "axion-3.0-CUSTOM-GMS-cheetah.zip",
  id: "a".repeat(32),
  romtype: "CUSTOM",
  size: 1536 * 1024 ** 2,
  version: "3.0",
  url: "https://staging.example.org/axion-3.0-CUSTOM-GMS-cheetah.zip",
};

function makeOkReleaseResponse(): Response {
  return new Response(JSON.stringify(RELEASE), { status: 200 });
}

function renderLoader(root: Root, overrides?: Partial<CustomOtaJsonLoaderProps>): void {
  renderInAct(
    root,
    <CustomOtaJsonLoader
      selectedDeviceCodename="cheetah"
      customReleaseOverride={null}
      onCustomReleaseChange={noop}
      onSwitchToMode={noop}
      disabled={false}
      {...overrides}
    />,
  );
}

function findButton(container: TestNode, text: string) {
  const match = container.querySelectorAll("button").find((el) => el.textContent.includes(text));
  return asHtmlElement(match ?? null, text);
}

function readAlertText(container: TestNode): string {
  return asHtmlElement(container.querySelector('[role="alert"]'), "alert").textContent;
}

async function fillAndSubmit(container: TestNode, value?: string, submits = 1): Promise<void> {
  if (value !== undefined) {
    const input = Object.assign(asHtmlElement(container.querySelector("input"), "input"), {
      attachEvent: noop,
      detachEvent: noop,
    });
    act(() => {
      input.dispatchEvent(new TestEvent("focusin"));
      Object.assign(input, { value }).dispatchEvent(new TestEvent("keyup"));
      input.dispatchEvent(new TestEvent("focusout"));
    });
  }
  await act(async () => {
    const form = asHtmlElement(container.querySelector("form"), "form");
    for (let index = 0; index < submits; index += 1) {
      form.dispatchEvent(new TestEvent("submit"));
    }
    await Promise.resolve();
  });
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStreamResponse(chunks: Uint8Array[], init?: ResponseInit) {
  let canceled = false;
  let index = 0;
  const res = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) {
          controller.enqueue(chunks[index]);
          index += 1;
        } else {
          controller.close();
        }
      },
      cancel() {
        canceled = true;
      },
    }),
    init,
  );
  return { res, isCanceled: () => canceled };
}

type FetchMock = (init?: RequestInit, url?: string) => Promise<Response>;

async function withFetch(impl: FetchMock, run: () => Promise<void>): Promise<void> {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = ((url: RequestInfo | URL, init?: RequestInit) =>
    impl(init, `${url}`)) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = savedFetch;
  }
}

describe("CustomOtaJsonLoader", () => {
  afterEach(cleanupActiveTestDom);

  it("collapses by default, enforces 44px Clear target, and toggles aria-controls", () => {
    const { appRoot, root } = installTestDom();
    renderLoader(root);
    const toggle = findButton(appRoot, "Load custom release URL");
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(toggle.getAttribute("aria-controls"), null);
    assert.equal(appRoot.querySelector("form"), null);
    toggle.click();
    const panelId = toggle.getAttribute("aria-controls");
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.ok(Boolean(panelId) && appRoot.querySelector(`[id="${panelId}"]`) !== null);
    toggle.click();
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    renderLoader(root, { customReleaseOverride: RELEASE });
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    const clearCls = findButton(appRoot, "Clear").getAttribute("class") ?? "";
    assert.ok(clearCls.includes("min-h-[44px]") && clearCls.includes("sm:min-h-[36px]"));
    const relName = appRoot.querySelectorAll("p").find((el) => el.textContent === RELEASE.filename);
    assert.ok((relName?.getAttribute("class") ?? "").includes("wrap-anywhere"));
  });

  it("reopens collapsed disclosure when in-flight fetch settles or override changes", async () => {
    const { appRoot, root } = installTestDom();
    let pending = makeDeferred<Response>();
    const loaded: Array<OtaReleaseEntry | null> = [];
    const onCustomReleaseChange = (rel: OtaReleaseEntry | null) => {
      loaded.push(rel);
    };
    await withFetch(() => {
      pending = makeDeferred<Response>();
      return pending.promise;
    }, async () => {
      renderLoader(root, { onCustomReleaseChange });
      const toggle = findButton(appRoot, "Load custom release URL");
      toggle.click();
      await fillAndSubmit(appRoot, OTA_URL);
      toggle.click();
      assert.equal(toggle.getAttribute("aria-expanded"), "false");
      await act(async () => {
        pending.resolve(new Response("bad", { status: 502 }));
      });
      assert.equal(toggle.getAttribute("aria-expanded"), "true");
      assert.ok(/HTTP 502/.test(readAlertText(appRoot)));
      renderLoader(root, { customReleaseOverride: RELEASE, onCustomReleaseChange });
      await fillAndSubmit(appRoot);
      toggle.click();
      await act(async () => {
        pending.resolve(makeOkReleaseResponse());
      });
      assert.equal(toggle.getAttribute("aria-expanded"), "true");
      assert.equal(loaded[0]?.filename, RELEASE.filename);
    });
  });

  it("blocks disabled actions, connects override buttons, and rejects empty submit", async () => {
    const { appRoot, root } = installTestDom();
    let clicks = 0;
    let calls = 0;
    const bump = () => {
      clicks += 1;
    };
    renderLoader(root, {
      disabled: true,
      customReleaseOverride: RELEASE,
      onCustomReleaseChange: bump,
      onSwitchToMode: bump,
    });
    for (const label of ["Clear", "Use for update", "Use for clean install"]) {
      findButton(appRoot, label).click();
    }
    const input = asHtmlElement(appRoot.querySelector("input"), "input");
    const submit = asHtmlElement(appRoot.querySelector('button[type="submit"]'), "load");
    assert.ok(input.disabled && submit.disabled);
    const modes: FlashMode[] = [];
    const cleared: Array<OtaReleaseEntry | null> = [];
    await withFetch(async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    }, async () => {
      renderLoader(root, {
        customReleaseOverride: RELEASE,
        onSwitchToMode: (mode) => {
          modes.push(mode);
        },
        onCustomReleaseChange: (rel) => {
          cleared.push(rel);
        },
      });
      findButton(appRoot, "Use for update").click();
      findButton(appRoot, "Use for clean install").click();
      findButton(appRoot, "Clear").click();
      await fillAndSubmit(appRoot);
      const errEl = asHtmlElement(appRoot.querySelector('[role="alert"]'), "alert");
      const errId = errEl.getAttribute("id");
      assert.equal(clicks, 0);
      assert.equal(calls, 0);
      assert.deepEqual(modes, ["ota-update", "clean"]);
      assert.deepEqual(cleared, [null]);
      assert.equal(errEl.textContent, "Enter a valid HTTPS release JSON URL.");
      assert.equal(Boolean(errId) && input.getAttribute("aria-describedby") === errId, true);
    });
  });

  it(
    "clears visible alert on device change and aborts in-flight fetch on device, " +
      "disabled, or unmount",
    async () => {
    const { appRoot, root } = installTestDom();
    const stale: Array<OtaReleaseEntry | null> = [];
    const latest: Array<OtaReleaseEntry | null> = [];
    let lastSignal: AbortSignal | undefined;
    let calls = 0;
    let pending = makeDeferred<Response>();
    const errStream = makeStreamResponse([ENCODER.encode("bad")], { status: 502 });
    const makeDeferredFetch: FetchMock = (init) => {
      calls += 1;
      lastSignal = init?.signal ?? undefined;
      pending = makeDeferred<Response>();
      return pending.promise;
    };
    const responses: FetchMock[] = [
      makeDeferredFetch,
      async () => errStream.res,
      makeDeferredFetch,
      makeDeferredFetch,
      makeDeferredFetch,
    ];
    await withFetch((init, url) => {
      const next = responses.shift();
      return next ? next(init, url) : Promise.reject(new Error("Unexpected fetch"));
    }, async () => {
      const onLatest = (rel: OtaReleaseEntry | null) => {
        latest.push(rel);
      };
      renderLoader(root, {
        onCustomReleaseChange: (rel) => {
          stale.push(rel);
        },
      });
      findButton(appRoot, "Load custom release URL").click();
      await fillAndSubmit(appRoot, OTA_URL, 2);
      renderLoader(root, { onCustomReleaseChange: onLatest });
      await act(async () => {
        pending.resolve(makeOkReleaseResponse());
      });
      assert.equal(calls, 1);
      assert.equal(stale.length, 0);
      assert.equal(latest[0]?.filename, RELEASE.filename);

      await fillAndSubmit(appRoot);
      assert.equal(errStream.isCanceled(), true);
      assert.ok(/HTTP 502/.test(readAlertText(appRoot)));
      renderLoader(root, { selectedDeviceCodename: "lynx", onCustomReleaseChange: onLatest });
      assert.equal(appRoot.querySelector('[role="alert"]'), null);

      await fillAndSubmit(appRoot);
      renderLoader(root, { selectedDeviceCodename: "oriole", onCustomReleaseChange: onLatest });
      assert.equal(lastSignal?.aborted, true);
      await act(async () => {
        pending.resolve(makeOkReleaseResponse());
      });
      assert.equal(latest.length, 1);

      await fillAndSubmit(appRoot);
      renderLoader(root, {
        selectedDeviceCodename: "oriole",
        disabled: true,
        onCustomReleaseChange: onLatest,
      });
      assert.equal(lastSignal?.aborted, true);
      await act(async () => {
        pending.resolve(makeOkReleaseResponse());
      });
      assert.equal(latest.length, 1);

      renderLoader(root, {
        selectedDeviceCodename: "oriole",
        disabled: false,
        onCustomReleaseChange: onLatest,
      });
      await fillAndSubmit(appRoot);
      renderInAct(root, null);
      assert.equal(lastSignal?.aborted, true);
      await act(async () => {
        pending.resolve(makeOkReleaseResponse());
      });
      assert.equal(latest.length, 1);
    });
  });
});
