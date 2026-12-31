// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import DeviceImage from "./DeviceImage";

describe("DeviceImage", () => {
  it("renders custom fallback when sources are empty", () => {
    const html = renderToStaticMarkup(
      <DeviceImage
        sources={[]}
        alt="Phone"
        fallback={<span data-testid="custom-fallback">Missing</span>}
      />,
    );
    assert.match(html, /data-testid="custom-fallback"/);
    assert.match(html, /Missing/);
    assert.doesNotMatch(html, /<img\b/);
  });

  it("renders custom fallback when sources contain only whitespace", () => {
    const html = renderToStaticMarkup(
      <DeviceImage
        sources={["", "   "]}
        alt="Phone"
        fallback={<span>Unavailable</span>}
      />,
    );
    assert.equal(html, "<span>Unavailable</span>");
  });

  it("renders empty output when fallback is explicitly null", () => {
    const html = renderToStaticMarkup(
      <DeviceImage sources={[]} alt="Phone" fallback={null} />,
    );
    assert.equal(html, "");
  });

  it("renders default placeholder icon when fallback is omitted", () => {
    const html = renderToStaticMarkup(
      <DeviceImage sources={[]} alt="Phone" className="object-contain" />,
    );
    assert.match(html, /<div class="flex items-center justify-center object-contain">/);
    assert.match(html, /<svg\b/);
  });

  it("skips blank sources and renders the first valid image", () => {
    const html = renderToStaticMarkup(
      <DeviceImage
        sources={["", "  ", "https://example.com/device.png"]}
        alt="Example Phone"
        className="object-contain"
        fallback={<span>Fallback</span>}
      />,
    );
    assert.match(html, /<img\b/);
    assert.match(html, /src="https:\/\/example\.com\/device\.png"/);
    assert.match(html, /alt="Example Phone"/);
    assert.doesNotMatch(html, /Fallback/);
  });
});
