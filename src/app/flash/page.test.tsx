// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, isValidElement, Suspense, type ReactNode } from "react";
import { OFFICIAL_DOWNLOADS_URL } from "@/lib/flasher/catalog";
import type { OfficialDeviceSummary } from "@/lib/flasher/types";
import WebFlasherWorkbench, {
  type WebFlasherWorkbenchProps,
} from "@/components/flasher/WebFlasherWorkbench";
import { asHtmlElement, cleanupActiveTestDom, installTestDom, renderInAct,
  type DomHarness } from "@/components/flasher/domTestHarness";
import FlashPage, { metadata, revalidate } from "./page";

const DEVICE_IMAGES_URL =
  "https://raw.githubusercontent.com/AxionAOSP/AxionAOSP.github.io/main_bk/device_images.json";
const DEVICES: OfficialDeviceSummary[] = [
  { codename: "cheetah", name: "Pixel 7 Pro", brand: "Google", status: "active",
    maintainer_ids: ["maint"], ota: { gms: "https://example.invalid/ota/GMS/cheetah.json" } },
  { codename: "lynx", name: "Pixel 7a", brand: "Google", status: "active",
    maintainer_ids: ["maint"], ota: { gms: "https://example.invalid/ota/GMS/lynx.json" } },
];

type SuspenseElementProps = {
  children?: ReactNode;
  fallback?: ReactNode;
};

function findSuspenseFallback(node: ReactNode): ReactNode {
  if (!isValidElement<SuspenseElementProps>(node)) {
    return null;
  }
  if (node.type === Suspense) {
    return node.props.fallback ?? null;
  }
  const kids = Array.isArray(node.props.children) ? node.props.children : [node.props.children];
  return kids.map(findSuspenseFallback).find((item) => item !== null) ?? null;
}

function findWorkbenchProps(node: ReactNode): WebFlasherWorkbenchProps | null {
  if (!isValidElement<Partial<WebFlasherWorkbenchProps> & { children?: ReactNode }>(node)) {
    return null;
  }
  if (node.type === WebFlasherWorkbench && Array.isArray(node.props.initialDevices)) {
    return {
      initialDevices: node.props.initialDevices,
      initialDeviceImages: node.props.initialDeviceImages,
    };
  }
  const kids = Array.isArray(node.props.children) ? node.props.children : [node.props.children];
  return kids.map(findWorkbenchProps).find((item) => item !== null) ?? null;
}

async function loadPageWithImages(
  onImages: (init?: RequestInit) => Promise<Response>
): Promise<WebFlasherWorkbenchProps> {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "fetch", {
    configurable: true, writable: true,
    value: (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input
        : input instanceof URL ? input.href : input.url;
      if (url === OFFICIAL_DOWNLOADS_URL) {
        return Promise.resolve(new Response(JSON.stringify({ devices: DEVICES })));
      }
      if (url === DEVICE_IMAGES_URL) {
        return onImages(init);
      }
      return Promise.resolve(new Response(JSON.stringify({ files: [] })));
    },
  });
  try {
    const props = findWorkbenchProps(await FlashPage());
    assert.ok(props !== null, "expected WebFlasherWorkbench props");
    return props;
  } finally {
    if (prev) {
      Object.defineProperty(globalThis, "fetch", prev);
    } else {
      Reflect.deleteProperty(globalThis, "fetch");
    }
  }
}

type MountedCatalogContext = DomHarness & {
  page: ReactNode;
  catalogCalls: number;
};

async function mountWithCatalog(
  onCatalog: () => Promise<Response>,
  verify: (ctx: MountedCatalogContext) => void
): Promise<void> {
  let catalogCalls = 0;
  const prev = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "fetch", {
    configurable: true, writable: true,
    value: (input: string | URL | Request) => {
      const url = typeof input === "string" ? input
        : input instanceof URL ? input.href : input.url;
      if (url !== OFFICIAL_DOWNLOADS_URL) {
        return Promise.resolve(new Response(JSON.stringify({ files: [] })));
      }
      catalogCalls += 1;
      return onCatalog();
    },
  });
  try {
    const page = await FlashPage();
    const dom = installTestDom();
    renderInAct(dom.root, page);
    await act(async () => {
      for (let i = 0; i < 12; i += 1) {
        await Promise.resolve();
      }
    });
    verify({ ...dom, page, catalogCalls });
  } finally {
    cleanupActiveTestDom();
    if (prev) {
      Object.defineProperty(globalThis, "fetch", prev);
    } else {
      Reflect.deleteProperty(globalThis, "fetch");
    }
  }
}

describe("FlashPage", () => {
  it("hydrates main workbench with official devices and accessible Suspense fallback", async () => {
    assert.equal(revalidate, 3600);
    assert.equal(metadata.title, "Web Installer | Axion OS");
    assert.equal(
      metadata.description,
      "Install or update AxionOS on your phone from your browser over USB."
    );
    const ok = () => Promise.resolve(new Response(JSON.stringify({ devices: DEVICES })));
    await mountWithCatalog(ok, ({ document, root, page, catalogCalls }) => {
      assert.equal(document.querySelectorAll("main").length, 1);
      assert.equal(asHtmlElement(document.querySelector("h1"), "h1").textContent, "Web Installer");
      assert.equal(document.querySelector('input[aria-label="Search AxionOS devices"]'), null);
      const props = findWorkbenchProps(page);
      assert.deepEqual(props?.initialDevices.map((d) => d.codename), ["cheetah", "lynx"]);
      assert.ok(document.body.textContent.includes("WebUSB is not available in this browser."));
      assert.ok(document.body.textContent.includes("Downloads page"));
      assert.equal(
        document.body.textContent.includes("Connect your phone and select Check device"), false
      );
      assert.equal(catalogCalls, 1);
      const fallback = findSuspenseFallback(page);
      assert.ok(fallback !== null);
      renderInAct(root, fallback);
      const status = asHtmlElement(document.querySelector('[role="status"]'), "skeleton status");
      assert.equal(status.getAttribute("aria-busy"), "true");
      assert.equal(status.getAttribute("aria-label"), "Loading Web Installer");
      assert.ok(status.textContent.includes("Loading Web Installer"));
      assert.ok(status.querySelectorAll('[aria-hidden="true"]').length >= 2);
    });
  });
  it("falls back to an empty initial device list on HTTP 500 or network failure", async () => {
    const fail = () => Promise.resolve(new Response("upstream failure", { status: 500 }));
    await mountWithCatalog(fail, ({ document, catalogCalls }) => {
      assert.equal(document.querySelectorAll("main").length, 1);
      assert.equal(asHtmlElement(document.querySelector("h1"), "h1").textContent, "Web Installer");
      assert.equal(catalogCalls, 2);
      assert.ok(document.body.textContent.includes("HTTP 500"));
    });
    await mountWithCatalog(() => Promise.reject(new Error("offline")), ({ document }) => {
      assert.equal(document.querySelectorAll("main").length, 1);
      assert.ok(document.body.textContent.includes("offline"));
    });
  });

  it("parses safe HTTPS device images into workbench props and filters unsafe entries",
    async () => {
      let sawAbortSignal = false;
      const payload = {
        devices: [
          { codename: "cheetah", imageUrl: "https://cdn.example.com/cheetah.png" },
          { codename: "  lynx  ", imageUrl: "  https://cdn.example.com/lynx.webp  " },
          { codename: "http_dev", imageUrl: "http://cdn.example.com/a.png" },
          { codename: "js_dev", imageUrl: "javascript:alert(1)" },
          { codename: "cred_dev", imageUrl: "https://user:pass@cdn.example.com/b.png" },
          { codename: "ctrl_dev", imageUrl: "https://cdn.example.com/c.png\n" },
          { codename: "nul_dev", imageUrl: "https://cdn.example.com/d\u0000.png" },
          { codename: "__proto__", imageUrl: "https://cdn.example.com/proto.png" },
          { codename: "constructor", imageUrl: "https://cdn.example.com/ctor.png" },
          { codename: "Prototype", imageUrl: "https://cdn.example.com/ptype.png" },
          { codename: "   ", imageUrl: "https://cdn.example.com/blank.png" },
          null,
        ],
      };
      const props = await loadPageWithImages((init) => {
        sawAbortSignal = init?.signal instanceof AbortSignal && !init.signal.aborted;
        return Promise.resolve(new Response(JSON.stringify(payload)));
      });
      assert.equal(sawAbortSignal, true);
      assert.deepEqual(props.initialDeviceImages, {
        cheetah: "https://cdn.example.com/cheetah.png",
        lynx: "https://cdn.example.com/lynx.webp",
      });
      assert.equal(Object.hasOwn(props.initialDeviceImages ?? {}, "__proto__"), false);
      assert.equal(Object.hasOwn(props.initialDeviceImages ?? {}, "constructor"), false);
      assert.equal(Object.hasOwn(props.initialDeviceImages ?? {}, "Prototype"), false);
    });

  it("cancels non-OK device image responses and falls back on network or JSON errors",
    async () => {
      let bodyCancelled = false;
      const nonOkStream = new ReadableStream({
        cancel() {
          bodyCancelled = true;
        },
      });
      const nonOk = await loadPageWithImages(() =>
        Promise.resolve(new Response(nonOkStream, { status: 502 }))
      );
      await Promise.resolve();
      assert.deepEqual(nonOk.initialDeviceImages, {});
      assert.equal(bodyCancelled, true);
      const netErr = await loadPageWithImages(() => Promise.reject(new Error("offline")));
      assert.deepEqual(netErr.initialDeviceImages, {});
      const aborted = await loadPageWithImages(() =>
        Promise.reject(new DOMException("aborted", "AbortError"))
      );
      assert.deepEqual(aborted.initialDeviceImages, {});
      const badJson = await loadPageWithImages(() =>
        Promise.resolve(new Response("{not-json", { status: 200 }))
      );
      assert.deepEqual(badJson.initialDeviceImages, {});
      const badShape = await loadPageWithImages(() =>
        Promise.resolve(new Response(JSON.stringify({ devices: "bad" })))
      );
      assert.deepEqual(badShape.initialDeviceImages, {});
    });
});
