// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  NON_SUPER_VALUES,
  deriveTopologyFromFastbootVars,
  parseFastbootUint,
  parseVarBool,
} from "./fastbootTopology";
import type { DeviceTopologyType } from "./types";

type TopologyCase = [vars: Record<string, string>, expected: DeviceTopologyType];

function assertCases(cases: TopologyCase[]): void {
  for (const [vars, expected] of cases) {
    assert.equal(deriveTopologyFromFastbootVars(vars), expected);
  }
}

describe("NON_SUPER_VALUES", () => {
  it("contains marker values and excludes real partition names", () => {
    for (const value of ["", "none", "no", "false", "0", "unknown", "not supported"]) {
      assert.equal(NON_SUPER_VALUES.has(value), true);
    }
    assert.equal(NON_SUPER_VALUES.has("super"), false);
    assert.equal(NON_SUPER_VALUES.has("raw"), false);
  });
});

describe("parseVarBool", () => {
  it("parses truthy and falsy fastboot variable strings case-insensitively", () => {
    assert.equal(parseVarBool("yes"), true);
    assert.equal(parseVarBool(" TRUE "), true);
    assert.equal(parseVarBool("1"), true);
    assert.equal(parseVarBool("no"), false);
    assert.equal(parseVarBool("False"), false);
    assert.equal(parseVarBool(" 0 "), false);
  });

  it("returns null for empty, unknown, missing, and prototype keys", () => {
    const invalid = [
      null,
      undefined,
      "",
      "   ",
      "maybe",
      "2",
      "constructor",
      "__proto__",
      "toString",
    ];
    for (const value of invalid) {
      assert.equal(parseVarBool(value), null);
    }
  });
});

describe("parseFastbootUint", () => {
  it("parses decimal and 0x-prefixed hexadecimal unsigned integers", () => {
    assert.equal(parseFastbootUint("0"), 0);
    assert.equal(parseFastbootUint(" 42 "), 42);
    assert.equal(parseFastbootUint("0x0"), 0);
    assert.equal(parseFastbootUint("0x2"), 2);
    assert.equal(parseFastbootUint(" 0X1a "), 26);
  });

  it("returns null for unprefixed hex, negative, fractional, and unsafe integers", () => {
    const invalid = [
      null,
      undefined,
      "",
      "  ",
      "-1",
      "1.5",
      "2a",
      "0x",
      "9007199254740992",
      "0x20000000000000",
    ];
    for (const value of invalid) {
      assert.equal(parseFastbootUint(value), null);
    }
  });
});

const VAB_CASES: TopologyCase[] = [
  [
    {
      "slot-count": "2",
      "current-slot": "a",
      "dynamic-partition": "true",
      "snapshot-update-status": "none",
    },
    "ab-vab",
  ],
  [{ "slot-count": "2", "snapshot-update-status": "MERGING" }, "ab-vab"],
  [
    { "slot-count": "2", "is-userspace": "yes", "snapshot-update-status": "snapshotted" },
    "ab-vab",
  ],
  [{ "slot-count": "2", "virtual-ab": "1" }, "ab-vab"],
  [{ "slot-count": "2", "is-virtual-ab": "yes" }, "ab-vab"],
  [
    {
      "slot-count": "2",
      "dynamic-partition": "true",
      "virtual-ab": "false",
      "snapshot-update-status": "merging",
    },
    "ab-dynamic",
  ],
  [{ "slot-count": "2", "virtual-ab": "true", "is-virtual-ab": "0" }, "ab-legacy"],
  [
    {
      "slot-count": "2",
      "is-userspace": "yes",
      "dynamic-partition": "true",
      "snapshot-update-status": "none",
    },
    "ab-dynamic",
  ],
  [
    {
      "slot-count": "2",
      "is-userspace": "yes",
      "snapshot-update-status": "none",
      "super-partition-name": "super",
      "dynamic-partition": "false",
    },
    "ab-legacy",
  ],
  [
    { "slot-count": "2", "dynamic-partition": "false", "snapshot-update-status": "merging" },
    "ab-legacy",
  ],
  [{ "slot-count": "2", "snapshot-update-status": "none" }, "ab-legacy"],
  [{ "slot-count": "0", "snapshot-update-status": "none" }, "a-only-legacy"],
];

const AB_MODE_CASES: TopologyCase[] = [
  [
    { "slot-count": "0x2", "current-slot": "_b", "super-partition-name": "super" },
    "ab-dynamic",
  ],
  [{ "current-slot": "_a", "is-logical:system_a": "true" }, "ab-dynamic"],
  [
    {
      "slot-count": "2",
      "is-userspace": "yes",
      "super-partition-name": "super",
      "partition-size:super": "0x1000",
    },
    "ab-dynamic",
  ],
  [
    {
      "slot-count": "2",
      "is-userspace": "yes",
      "super-partition-name": "super",
      "partition-type:super": "raw",
    },
    "ab-dynamic",
  ],
  [
    {
      "slot-count": "2",
      "is-userspace": "yes",
      "super-partition-name": "super",
      "dynamic-partition": "false",
    },
    "ab-legacy",
  ],
  [
    {
      "slot-count": "2",
      "is-userspace": "yes",
      "super-partition-name": "super",
      "is-logical:system_a": "no",
    },
    "ab-legacy",
  ],
  [{ "slot-count": "2", "is-userspace": "yes", "super-partition-name": "super" }, "ab-legacy"],
  [{ "has-slot:boot": "yes" }, "ab-legacy"],
];

const SUPER_EVIDENCE_CASES: TopologyCase[] = [
  [
    {
      "slot-count": "2",
      "current-slot": "a",
      "partition-size:super": "0x200000000",
      "partition-type:super": "raw",
      "snapshot-update-status": "none",
    },
    "ab-vab",
  ],
  [{ "slot-count": "0", "partition-size:super": "0x200000000" }, "a-only-dynamic"],
  [
    { "slot-count": "2", "partition-size:super": "0x0", "partition-type:super": "raw" },
    "ab-legacy",
  ],
  [
    { "slot-count": "2", "super-partition-name": "none", "partition-size:super": "0x200000000" },
    "ab-legacy",
  ],
  [
    { "slot-count": "2", "super-partition-name": "system_a", "is-logical:system_a": "no" },
    "ab-dynamic",
  ],
  [
    { "slot-count": "0", "super-partition-name": "system", "is-logical:system": "no" },
    "a-only-dynamic",
  ],
  [
    { "slot-count": "2", "is-logical:system_a": "no", "partition-size:super": "0x200000000" },
    "ab-dynamic",
  ],
  [
    {
      "slot-count": "2",
      "super-partition-name": "super",
      "partition-size:super": "0x0",
      "partition-type:super": "raw",
      "snapshot-update-status": "none",
    },
    "ab-legacy",
  ],
];

const SLOTTED_LOGICAL_CASES: TopologyCase[] = [
  [{ "is-logical:vendor_a": "true" }, "ab-dynamic"],
  [{ "  IS-LOGICAL:PRODUCT_B ": " YES ", "  ": "ignored" }, "ab-dynamic"],
  [{ "is-logical:_a": "true" }, "unknown"],
  [{ "is-logical:system_a": "false" }, "unknown"],
];

const PRECEDENCE_CASES: TopologyCase[] = [
  [
    { "slot-count": "0", "super-partition-name": "super", "is-logical:system": "yes" },
    "a-only-dynamic",
  ],
  [{ "has-slot:boot": "0", "dynamic-partition": "true" }, "a-only-dynamic"],
  [{ "has-slot:boot": "no", "is-logical:system_a": "no" }, "a-only-legacy"],
  [{ "is-logical:system": "yes", "is-logical:system_a": "no" }, "a-only-dynamic"],
  [{ "is-logical:system": "no" }, "unknown"],
  [{ "slot-count": "1", "current-slot": "a" }, "a-only-legacy"],
  [{ "slot-count": "0", "current-slot": "a" }, "a-only-legacy"],
  [{ "is-userspace": "yes" }, "unknown"],
  [{ "dynamic-partition": "true" }, "unknown"],
  [{}, "unknown"],
  [
    {
      product: "beryllium",
      "slot-count": "bad",
      "current-slot": "INVALID",
      constructor: "polluted",
    },
    "unknown",
  ],
];

describe("deriveTopologyFromFastbootVars", () => {
  it("classifies Virtual A/B only for A/B dynamic or active snapshot states", () => {
    assertCases(VAB_CASES);
  });

  it("classifies A/B dynamic and legacy devices across bootloader and fastbootd", () => {
    assertCases(AB_MODE_CASES);
  });

  it("detects super partition evidence and retrofit dynamic layouts", () => {
    assertCases(SUPER_EVIDENCE_CASES);
  });

  it("infers A/B topology from slotted logical vars and rejects bare suffixes", () => {
    assertCases(SLOTTED_LOGICAL_CASES);
  });

  it("honors slot-count precedence and returns unknown when slot topology is missing", () => {
    assertCases(PRECEDENCE_CASES);
  });
});
