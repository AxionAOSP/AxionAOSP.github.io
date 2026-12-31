// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import SmoothScrolling from "./SmoothScrolling";

describe("SmoothScrolling", () => {
  it("renders child content during SSR without browser globals", () => {
    const html = renderToStaticMarkup(
      <SmoothScrolling>
        <main data-testid="smooth-root">Axion</main>
      </SmoothScrolling>,
    );
    assert.equal(html, '<main data-testid="smooth-root">Axion</main>');
  });

  it("preserves multiple sibling children in order during SSR", () => {
    const html = renderToStaticMarkup(
      <SmoothScrolling>
        <header>Top</header>
        <section>Body</section>
      </SmoothScrolling>,
    );
    assert.equal(html, "<header>Top</header><section>Body</section>");
  });

  it("renders empty markup when children is null", () => {
    const html = renderToStaticMarkup(<SmoothScrolling>{null}</SmoothScrolling>);
    assert.equal(html, "");
  });
});
