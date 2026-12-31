// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseAndroidInfo,
  parseAndroidInfoRequirements,
  parseFastbootInfo,
} from "./fastbootMetadata";

describe("parseFastbootInfo", () => {
  it("parses flash tasks with default filenames, custom paths, and flags", () => {
    const input = [
      "version 1",
      "flash boot",
      "flash dts dt.img",
      "flash --apply-vbmeta vbmeta",
      "flash --slot-other system system_other.img",
      "flash --slot-other --apply-vbmeta vbmeta_system vbmeta_other.img",
    ].join("\n");

    assert.deepEqual(parseFastbootInfo(input), [
      {
        kind: "flash", partition: "boot", filename: "boot.img",
        slotOther: false, applyVbmeta: false, ifWipe: false,
      },
      {
        kind: "flash", partition: "dts", filename: "dt.img",
        slotOther: false, applyVbmeta: false, ifWipe: false,
      },
      {
        kind: "flash", partition: "vbmeta", filename: "vbmeta.img",
        slotOther: false, applyVbmeta: true, ifWipe: false,
      },
      {
        kind: "flash", partition: "system", filename: "system_other.img",
        slotOther: true, applyVbmeta: false, ifWipe: false,
      },
      {
        kind: "flash", partition: "vbmeta_system", filename: "vbmeta_other.img",
        slotOther: true, applyVbmeta: true, ifWipe: false,
      },
    ]);
  });

  it("parses reboot, update-super, erase, and if-wipe directives", () => {
    const input = [
      "reboot fastboot",
      "update-super",
      "erase cache",
      "if-wipe erase userdata",
      "if-wipe flash metadata metadata.img",
      "if-wipe update-super",
      "reboot bootloader",
      "reboot recovery",
      "reboot",
      "if-wipe reboot",
    ].join("\n");

    assert.deepEqual(parseFastbootInfo(input), [
      { kind: "reboot", target: "fastboot", ifWipe: false },
      { kind: "update-super", ifWipe: false },
      { kind: "erase", partition: "cache", ifWipe: false },
      { kind: "erase", partition: "userdata", ifWipe: true },
      {
        kind: "flash", partition: "metadata", filename: "metadata.img",
        slotOther: false, applyVbmeta: false, ifWipe: true,
      },
      { kind: "update-super", ifWipe: true },
      { kind: "reboot", target: "bootloader", ifWipe: false },
      { kind: "reboot", target: "recovery", ifWipe: false },
      { kind: "reboot", target: "system", ifWipe: false },
      { kind: "reboot", target: "system", ifWipe: true },
    ]);
  });

  it("handles CRLF line endings, comments, tabs, and empty inputs", () => {
    const input = [
      "# fastboot-info header",
      "  version\t1  ",
      "",
      "   # indented comment",
      "  flash\tboot\tboot_custom.img  ",
      "if-wipe\terase\tcache",
      "",
    ].join("\r\n");

    assert.deepEqual(parseFastbootInfo(input), [
      {
        kind: "flash", partition: "boot", filename: "boot_custom.img",
        slotOther: false, applyVbmeta: false, ifWipe: false,
      },
      { kind: "erase", partition: "cache", ifWipe: true },
    ]);
    assert.deepEqual(parseFastbootInfo(""), []);
    assert.deepEqual(parseFastbootInfo("# only comments\r\n\r\n# end"), []);
  });

  it("rejects invalid and unsupported fastboot-info version lines", () => {
    assert.throws(() => parseFastbootInfo("version 0\nflash boot"), /version/i);
    assert.throws(() => parseFastbootInfo("version 2\nflash boot"), /version/i);
    assert.throws(() => parseFastbootInfo("version 999999999999999999999"), /version/i);
    assert.throws(() => parseFastbootInfo("version"), /version/i);
    assert.throws(() => parseFastbootInfo("version abc"), /version/i);
    assert.throws(() => parseFastbootInfo("version 1.0"), /version/i);
    assert.throws(() => parseFastbootInfo("version 1 2"), /version/i);
  });

  it("rejects malformed fastboot-info commands, flags, and arguments", () => {
    assert.throws(() => parseFastbootInfo("if-wipe"), /subcommand/i);
    assert.throws(() => parseFastbootInfo("if-wipe if-wipe erase cache"), /Unknown/);
    assert.throws(() => parseFastbootInfo("if-wipe version 1"), /Unknown/);
    assert.throws(() => parseFastbootInfo("flash"), /partition/i);
    assert.throws(() => parseFastbootInfo("flash --slot-other --apply-vbmeta"), /partition/i);
    assert.throws(() => parseFastbootInfo("flash --unknown boot"), /flag/i);
    assert.throws(() => parseFastbootInfo("flash -x boot"), /flag/i);
    assert.throws(() => parseFastbootInfo("flash system system.img extra"), /extra argument/i);
    assert.throws(() => parseFastbootInfo("reboot system"), /reboot target/i);
    assert.throws(() => parseFastbootInfo("if-wipe reboot system"), /reboot target/i);
    assert.throws(() => parseFastbootInfo("reboot sideload"), /reboot target/i);
    assert.throws(() => parseFastbootInfo("reboot bootloader fastboot"), /extra arguments/i);
    assert.throws(() => parseFastbootInfo("update-super extra"), /update-super/i);
    assert.throws(() => parseFastbootInfo("erase"), /erase/i);
    assert.throws(() => parseFastbootInfo("erase cache userdata"), /erase/i);
    assert.throws(() => parseFastbootInfo("erase --bad"), /erase/i);
    assert.throws(() => parseFastbootInfo("unknown-op foo"), /Unknown/);
  });

  it("allows nested relative filenames and rejects unsafe partition and filename tokens", () => {
    assert.deepEqual(parseFastbootInfo("flash boot images/boot.img"), [
      {
        kind: "flash", partition: "boot", filename: "images/boot.img",
        slotOther: false, applyVbmeta: false, ifWipe: false,
      },
    ]);
    const badPartitions = [".", "..", "../boot", "/boot", "a/boot", "a\\boot"];
    for (const part of badPartitions) {
      assert.throws(() => parseFastbootInfo(`flash ${part}`), /Invalid partition name/);
      assert.throws(() => parseFastbootInfo(`erase ${part}`), /Invalid partition name/);
      assert.throws(() => parseFastbootInfo(`if-wipe erase ${part}`), /Invalid partition name/);
    }
    const badFilenames = [
      ".", "..", "../other.img", "./boot.img", "images/../boot.img",
      "images/./boot.img", "images//boot.img", "images/", "/etc/passwd", "sub\\boot.img",
    ];
    for (const name of badFilenames) {
      assert.throws(() => parseFastbootInfo(`flash boot ${name}`), /Invalid filename/);
    }
    assert.throws(() => parseFastbootInfo("if-wipe flash boot ../other.img"), /Invalid filename/);
  });
});

describe("parseAndroidInfoRequirements", () => {
  it("parses ordered requirements with board aliasing and colon variables", () => {
    const input = [
      "# requirements",
      "require board=cheetah|panther",
      "board=cheetah",
      "reject BOARD=bad|bad",
      "require-for-product:Cheetah board=cheetah",
      "require-for-product:  Panther   version-baseband = v1 | v2 ",
      "require has-slot:boot=yes",
      "require partition-type:userdata=f2fs",
      "require-for-product:reject foo=bar",
    ].join("\r\n");

    assert.deepEqual(parseAndroidInfoRequirements(input), [
      { kind: "require", variable: "product", product: null, values: ["cheetah", "panther"] },
      { kind: "require", variable: "product", product: null, values: ["cheetah"] },
      { kind: "reject", variable: "product", product: null, values: ["bad"] },
      { kind: "require", variable: "product", product: "cheetah", values: ["cheetah"] },
      {
        kind: "require", variable: "version-baseband", product: "panther",
        values: ["v1", "v2"],
      },
      { kind: "require", variable: "has-slot:boot", product: null, values: ["yes"] },
      {
        kind: "require", variable: "partition-type:userdata", product: null,
        values: ["f2fs"],
      },
      { kind: "require", variable: "foo", product: "reject", values: ["bar"] },
    ]);
  });

  it("preserves empty RHS options and deduplicates values per line", () => {
    const input = [
      "require version-baseband=",
      "reject version-baseband=",
      "require version-baseband=v1|",
      "require pipe-only= | ",
      "require board=cheetah||panther| ",
      "require version-os=14=rev1",
    ].join("\n");

    assert.deepEqual(parseAndroidInfoRequirements(input), [
      { kind: "require", variable: "version-baseband", product: null, values: [""] },
      { kind: "reject", variable: "version-baseband", product: null, values: [""] },
      { kind: "require", variable: "version-baseband", product: null, values: ["v1", ""] },
      { kind: "require", variable: "pipe-only", product: null, values: [""] },
      {
        kind: "require", variable: "product", product: null,
        values: ["cheetah", "", "panther"],
      },
      { kind: "require", variable: "version-os", product: null, values: ["14=rev1"] },
    ]);
  });

  it("ignores malformed android-info lines without throwing", () => {
    const input = [
      "malformed line without equals",
      "=orphan",
      "   =value",
      "unknown board=cheetah",
      "require first second=value",
      "require-for-product:=value",
      "require-for-product:cheetah=value",
      "require-for-product:cheetah first second=value",
      "require-for-product : cheetah version-bootloader=1.0",
    ].join("\n");

    assert.deepEqual(parseAndroidInfoRequirements(input), []);
    assert.deepEqual(parseAndroidInfo(input), {});
  });
});

describe("parseAndroidInfo", () => {
  it("namespaces product-scoped keys, keeps empty RHS, and aliases board", () => {
    const input = [
      "require board=cheetah|panther",
      "require has-slot:boot=yes",
      "require partition-size:boot=0x4000000",
      "require-for-product:Cheetah version-bootloader=cloudripper-2.0",
      "require-for-product:reject foo=bar",
      "reject foo=baz",
      "require version-baseband=",
      "reject version-baseband=",
      "require version-os=14=rev1",
    ].join("\n");

    assert.deepEqual(parseAndroidInfo(input), {
      product: ["cheetah", "panther"],
      "has-slot:boot": ["yes"],
      "partition-size:boot": ["0x4000000"],
      "require-for-product:cheetah:version-bootloader": ["cloudripper-2.0"],
      "require-for-product:reject:foo": ["bar"],
      "reject:foo": ["baz"],
      "version-baseband": [""],
      "reject:version-baseband": [""],
      "version-os": ["14=rev1"],
    });
  });

  it("intersects duplicate require keys and unions reject and partition-exists", () => {
    const input = [
      "require board=cheetah|panther",
      "require product=cheetah|husky",
      "require-for-product:cheetah version-bootloader=v1|v2",
      "require-for-product:cheetah version-bootloader=v2|v3",
      "reject version-bootloader=v1|v2",
      "reject version-bootloader=v2|v3",
      "require partition-exists=vendor",
      "require partition-exists=init_boot",
      "require version-baseband=v1|",
      "require version-baseband=",
    ].join("\r\n");

    assert.deepEqual(parseAndroidInfo(input), {
      product: ["cheetah"],
      "require-for-product:cheetah:version-bootloader": ["v2"],
      "reject:version-bootloader": ["v1", "v2", "v3"],
      "partition-exists": ["vendor", "init_boot"],
      "version-baseband": [""],
    });
  });

  it("keeps unsatisfiable require intersections empty and fail-closed", () => {
    const input = [
      "require board=cheetah|panther",
      "require product=husky|shiba",
      "require product=shiba",
    ].join("\n");

    const parsed = parseAndroidInfo(input);
    assert.deepEqual(parsed, { product: [] });
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, "product"), true);
  });

  it("blocks reserved prototype keys on the returned flat map", () => {
    const input = [
      "__proto__=polluted",
      "require __proto__=polluted",
      "require __PROTO__=polluted",
      "require constructor=polluted",
      "require prototype=polluted",
      "reject __proto__=bad",
      "reject constructor=bad",
      "require-for-product:__proto__ board=cheetah",
      "require-for-product:cheetah constructor=bad",
      "require-for-product:cheetah prototype=bad",
      "require board=cheetah",
    ].join("\n");

    assert.deepEqual(parseAndroidInfoRequirements(input), [
      { kind: "require", variable: "product", product: null, values: ["cheetah"] },
    ]);
    const parsed = parseAndroidInfo(input);
    assert.deepEqual(parsed, { product: ["cheetah"] });
    assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, "constructor"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, "prototype"), false);
    assert.deepEqual(Object.keys(parsed), ["product"]);
  });

  it("rejects reserved variable prefixes and colons in product names", () => {
    const input = [
      "reject product=cheetah",
      "require reject:product=panther",
      "require REJECT:product=husky",
      "reject reject:product=shiba",
      "require require-for-product:cheetah:product=panther",
      "require-for-product:cheetah reject:product=panther",
      "require-for-product:foo bar:baz=v1",
      "require-for-product:foo:bar baz=v2",
      "require-for-product:cheetah:extra product=cheetah",
      "require board=cheetah",
    ].join("\n");

    assert.deepEqual(parseAndroidInfoRequirements(input), [
      { kind: "reject", variable: "product", product: null, values: ["cheetah"] },
      { kind: "require", variable: "bar:baz", product: "foo", values: ["v1"] },
      { kind: "require", variable: "product", product: null, values: ["cheetah"] },
    ]);
    assert.deepEqual(parseAndroidInfo(input), {
      "reject:product": ["cheetah"],
      "require-for-product:foo:bar:baz": ["v1"],
      product: ["cheetah"],
    });
  });
});
