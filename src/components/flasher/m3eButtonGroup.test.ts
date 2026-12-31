// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  M3E_PILL_DESTRUCTIVE_CLASS, M3E_PILL_PRIMARY_CLASS, M3E_PILL_TONAL_CLASS,
  m3eConnectedSegmentClass,
} from "./m3eButtonGroup";

function hasAll(classes: string, expected: readonly string[]): boolean {
  const tokens = new Set(classes.split(/\s+/));
  return expected.every((token) => tokens.has(token));
}

function hasNone(classes: string, forbidden: readonly string[]): boolean {
  const tokens = new Set(classes.split(/\s+/));
  return forbidden.every((token) => !tokens.has(token));
}

describe("m3eConnectedSegmentClass", () => {
  it("rounds all corners for zero or single row items", () => {
    for (const count of [0, 1]) {
      const classes = m3eConnectedSegmentClass({ index: 0, count, selected: false });
      assert.equal(hasAll(classes, ["rounded-full"]), true);
      assert.equal(hasNone(classes, ["rounded-[8px]", "rounded-s-full", "col-span-2"]), true);
    }
  });

  it("assigns start, middle, and end row shapes and clamps out-of-range indices", () => {
    const start = m3eConnectedSegmentClass({ index: 0, count: 3, selected: false });
    const clampedStart = m3eConnectedSegmentClass({ index: -1, count: 3, selected: false });
    const middle = m3eConnectedSegmentClass({ index: 1, count: 3, selected: false });
    const end = m3eConnectedSegmentClass({ index: 2, count: 3, selected: false });
    const clampedEnd = m3eConnectedSegmentClass({ index: 9, count: 3, selected: false });

    assert.equal(hasAll(start, ["rounded-s-full", "rounded-e-[8px]"]), true);
    assert.equal(clampedStart, start);
    assert.equal(hasAll(middle, ["rounded-[8px]"]), true);
    assert.equal(hasNone(middle, ["rounded-s-full", "rounded-e-full"]), true);
    assert.equal(hasAll(end, ["rounded-s-[8px]", "rounded-e-full"]), true);
    assert.equal(clampedEnd, end);
  });

  it("rounds only outer corners for even grid-2 layouts", () => {
    const grid = "grid-2" as const;
    const single = m3eConnectedSegmentClass({ index: 0, count: 1, selected: false, responsiveGrid: grid });
    assert.equal(hasAll(single, ["rounded-full"]), true);

    const topStart = m3eConnectedSegmentClass({ index: 0, count: 6, selected: false, responsiveGrid: grid });
    const topEnd = m3eConnectedSegmentClass({ index: 1, count: 6, selected: false, responsiveGrid: grid });
    const midStart = m3eConnectedSegmentClass({ index: 2, count: 6, selected: false, responsiveGrid: grid });
    const bottomStart = m3eConnectedSegmentClass({ index: 4, count: 6, selected: false, responsiveGrid: grid });
    const bottomEnd = m3eConnectedSegmentClass({ index: 5, count: 6, selected: false, responsiveGrid: grid });
    const outOfRange = m3eConnectedSegmentClass({ index: 6, count: 6, selected: false, responsiveGrid: grid });

    assert.equal(hasAll(topStart, ["rounded-ss-2xl", "rounded-se-[4px]", "rounded-es-[4px]", "rounded-ee-[4px]"]), true);
    assert.equal(hasAll(topEnd, ["rounded-ss-[4px]", "rounded-se-2xl", "rounded-es-[4px]", "rounded-ee-[4px]"]), true);
    assert.equal(hasAll(midStart, ["rounded-ss-[4px]", "rounded-se-[4px]", "rounded-es-[4px]", "rounded-ee-[4px]"]), true);
    assert.equal(hasAll(bottomStart, ["rounded-ss-[4px]", "rounded-se-[4px]", "rounded-es-2xl", "rounded-ee-[4px]"]), true);
    assert.equal(hasAll(bottomEnd, ["rounded-ss-[4px]", "rounded-se-[4px]", "rounded-es-[4px]", "rounded-ee-2xl"]), true);
    assert.equal(hasAll(outOfRange, ["rounded-[4px]"]), true);
    assert.equal(hasNone(outOfRange, ["col-span-2"]), true);
  });

  it("spans both columns for the trailing odd item in grid-2 layouts", () => {
    const first = m3eConnectedSegmentClass({ index: 0, count: 3, selected: false, responsiveGrid: "grid-2" });
    const trailing = m3eConnectedSegmentClass({ index: 2, count: 3, selected: false, responsiveGrid: "grid-2" });

    assert.equal(hasNone(first, ["col-span-2", "rounded-es-2xl"]), true);
    assert.equal(
      hasAll(trailing, ["col-span-2", "rounded-ss-[4px]", "rounded-se-[4px]", "rounded-es-2xl", "rounded-ee-2xl"]),
      true,
    );
  });

  it("applies 2x2-to-4 shapes only for four-item groups and falls back to row shapes otherwise", () => {
    const first = m3eConnectedSegmentClass({ index: 0, count: 4, selected: false, responsiveGrid: "2x2-to-4" });
    const last = m3eConnectedSegmentClass({ index: 3, count: 4, selected: false, responsiveGrid: "2x2-to-4" });
    const threeItems = m3eConnectedSegmentClass({ index: 0, count: 3, selected: false, responsiveGrid: "2x2-to-4" });
    const invalidIndex = m3eConnectedSegmentClass({ index: 4, count: 4, selected: false, responsiveGrid: "2x2-to-4" });

    assert.equal(hasAll(first, ["rounded-ss-2xl", "sm:rounded-s-full", "sm:rounded-e-[8px]"]), true);
    assert.equal(hasAll(last, ["rounded-ee-2xl", "sm:rounded-s-[8px]", "sm:rounded-e-full"]), true);
    assert.equal(hasAll(threeItems, ["rounded-s-full", "rounded-e-[8px]"]), true);
    assert.equal(hasAll(invalidIndex, ["rounded-s-[8px]", "rounded-e-full"]), true);
  });

  it("uses pill shape for selected segments and preserves col-span-2 only for trailing odd grid-2 items", () => {
    const rowSelected = m3eConnectedSegmentClass({ index: 1, count: 3, selected: true });
    const gridOddSelected = m3eConnectedSegmentClass({ index: 2, count: 3, selected: true, responsiveGrid: "grid-2" });
    const gridEvenSelected = m3eConnectedSegmentClass({ index: 1, count: 2, selected: true, responsiveGrid: "grid-2" });

    assert.equal(hasAll(rowSelected, ["rounded-full"]), true);
    assert.equal(hasNone(rowSelected, ["rounded-[8px]", "col-span-2"]), true);
    assert.equal(hasAll(gridOddSelected, ["rounded-full", "col-span-2"]), true);
    assert.equal(hasNone(gridEvenSelected, ["col-span-2"]), true);
  });

  it("uses CSS theme tokens and consistent rounded-xl press radii with no raw hex literals", () => {
    const selected = m3eConnectedSegmentClass({ index: 0, count: 2, selected: true });
    const unselected = m3eConnectedSegmentClass({ index: 1, count: 2, selected: false });
    const allStyles = [
      M3E_PILL_PRIMARY_CLASS, M3E_PILL_TONAL_CLASS, M3E_PILL_DESTRUCTIVE_CLASS,
      selected, unselected,
    ];
    for (const style of allStyles) {
      assert.equal(style.includes("#"), false);
      assert.equal(style.includes("rounded-[12px]"), false);
      assert.equal(style.includes("var(--color-flasher-"), true);
    }
    assert.equal(hasAll(selected, ["enabled:active:rounded-xl"]), true);
    assert.equal(hasAll(M3E_PILL_PRIMARY_CLASS, ["enabled:active:rounded-xl"]), true);
  });

  it("uses mobile-safe text wrapping on pills and connected segments", () => {
    const rowMid = m3eConnectedSegmentClass({ index: 1, count: 3, selected: false });
    assert.equal(hasNone(rowMid, ["whitespace-nowrap"]), true);
    for (const pill of [M3E_PILL_PRIMARY_CLASS, M3E_PILL_TONAL_CLASS, M3E_PILL_DESTRUCTIVE_CLASS]) {
      assert.equal(hasAll(pill, ["whitespace-normal", "sm:whitespace-nowrap", "text-center"]), true);
      assert.equal(hasNone(pill, ["whitespace-nowrap"]), true);
    }
  });
});
