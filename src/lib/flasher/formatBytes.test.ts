// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatBytes } from "./formatBytes";

const KIB = 1024;

describe("formatBytes", () => {
  it("returns 0 B for zero, negative, and non-finite inputs", () => {
    const inputs = [0, -0, -1, -512, NaN, Infinity, -Infinity];
    assert.deepEqual(inputs.map(formatBytes), inputs.map(() => "0 B"));
  });

  it("formats byte values below one kibibyte", () => {
    const cases: ReadonlyArray<readonly [number, string]> = [
      [0.4, "0 B"],
      [1, "1 B"],
      [512, "512 B"],
      [1023.4, "1023 B"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(formatBytes(input), expected);
    }
  });

  it("promotes rounded values that reach the next unit boundary", () => {
    const cases: ReadonlyArray<readonly [number, string]> = [
      [1023.5, "1.0 KB"],
      [1023.9, "1.0 KB"],
      [1023.96 * KIB, "1.0 MB"],
      [1023.96 * KIB ** 2, "1.00 GB"],
      [1023.996 * KIB ** 3, "1.00 TB"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(formatBytes(input), expected);
    }
  });

  it("formats KB, MB, GB, and TB values and caps unit promotion at TB", () => {
    const cases: ReadonlyArray<readonly [number, string]> = [
      [KIB, "1.0 KB"],
      [1536, "1.5 KB"],
      [1.5 * KIB ** 2, "1.5 MB"],
      [2.25 * KIB ** 3, "2.25 GB"],
      [KIB ** 4, "1.00 TB"],
      [1024 * KIB ** 4, "1024.00 TB"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(formatBytes(input), expected);
    }
  });
});
