// SPDX-License-Identifier: Apache-2.0

import type {
  BootstrapPartitionSpec, CdnFileEntry, DeviceFlashProfile, DeviceSafetyNote,
  DeviceTopologyType, RecoveryEntryMethod, SlotFlashPolicy,
} from "./types";

const DEFAULT_FASTBOOT_RECOVERY_HINT =
  "Fastboot will reboot the device directly into Recovery Mode.";
const PIXEL_RECOVERY_HINT =
  "Use the Volume keys in bootloader mode to select Recovery Mode, " +
  "then press Power to confirm.";
const RECOVERY_ONLY_HINT =
  "Boot directly into your pre-installed custom recovery and open ADB Sideload.";
export const SAMSUNG_RECOVERY_HINT =
  "Samsung Download Mode does not support Fastboot. " +
  "Boot into your pre-installed custom recovery and start ADB Sideload.";

const FALLBACK_BOOTSTRAP_ORDER: readonly string[] = [
  "boot", "init_boot", "dtbo", "vendor_boot", "vendor_kernel_boot", "recovery",
];

function makeNote(
  id: string, severity: DeviceSafetyNote["severity"], title: string, detail: string
): DeviceSafetyNote {
  return { id, severity, title, detail };
}

export function isAbTopology(topology: DeviceTopologyType): boolean {
  return topology === "ab-vab" || topology === "ab-dynamic" || topology === "ab-legacy";
}

interface ProfileSpecInput {
  topology: DeviceTopologyType;
  supportsFastboot?: boolean;
  bootstrapPartitions?: readonly BootstrapPartitionSpec[];
  supportsWipeSuper?: boolean;
  wipeSuperRecommendedFromStock?: boolean;
  recoveryEntry: RecoveryEntryMethod;
  recoveryEntryHint: string;
  notes?: readonly DeviceSafetyNote[];
}

interface ProfileGroupEntry {
  codenames: readonly string[];
  spec: ProfileSpecInput;
}

interface ProfileEntry {
  codename: string;
  spec: ProfileSpecInput;
}

const BOOTLOADER_SLOT_ALL_HINT =
  "Boot into bootloader Fastboot mode (not userspace fastbootd), " +
  "flash vendor_boot with --slot=all, then reboot to recovery.";

function parts(
  names: readonly string[],
  slotPolicy: SlotFlashPolicy = "active"
): readonly BootstrapPartitionSpec[] {
  return names.map((partition) => ({ partition, filename: `${partition}.img`, slotPolicy }));
}

function fastbootGroup(
  codenames: readonly string[],
  bootstrapPartitions: readonly BootstrapPartitionSpec[],
  overrides: Partial<ProfileSpecInput> = {}
): ProfileGroupEntry {
  return {
    codenames,
    spec: {
      topology: "ab-vab",
      bootstrapPartitions,
      recoveryEntry: "fastboot-reboot-recovery",
      recoveryEntryHint: DEFAULT_FASTBOOT_RECOVERY_HINT,
      ...overrides,
    },
  };
}

function recOnlyGroup(
  codenames: readonly string[],
  topology: DeviceTopologyType,
  notes?: readonly DeviceSafetyNote[],
  overrides: Partial<ProfileSpecInput> = {}
): ProfileGroupEntry {
  return {
    codenames,
    spec: {
      topology,
      recoveryEntry: "recovery-only",
      recoveryEntryHint: RECOVERY_ONLY_HINT,
      ...(notes ? { notes } : {}),
      ...overrides,
    },
  };
}

const PARTS_VENDOR_BOOT = parts(["vendor_boot"]);
const PARTS_VENDOR_BOOT_ALL = parts(["vendor_boot"], "all");
const PARTS_RECOVERY = parts(["recovery"]);
const PARTS_RECOVERY_A_ONLY = parts(["recovery"], "none");
const PARTS_BOOT_VENDOR_BOOT = parts(["boot", "vendor_boot"]);
const PARTS_BOOT_VENDOR_DTBO = parts(["boot", "vendor_boot", "dtbo"]);
const PARTS_XIAOMI_AB_SUFFIX = parts(["boot", "dtbo", "vendor_boot"], "ab-suffix");
const PARTS_ONEPLUS_VBMETA = parts(["dtbo", "vbmeta", "vendor_boot", "boot"]);
const PARTS_BOOT_INIT_REC_VENDOR = parts(["boot", "vendor_boot", "init_boot", "recovery"]);
const PARTS_FULL_FIVE_IMAGE = parts(["boot", "dtbo", "init_boot", "recovery", "vendor_boot"]);

const DUAL_SLOT_MATCH_NOTE: Readonly<DeviceSafetyNote> = Object.freeze(makeNote(
  "giulia-dual-slot-firmware-match", "warning", "Match stock firmware on both slots",
  "Ensure identical stock OEM firmware is installed on both " +
    "slot A and slot B before flashing AxionOS."
));

const GENERIC_FALLBACK_NOTE: Readonly<DeviceSafetyNote> = Object.freeze(makeNote(
  "generic-profile-fallback", "info", "Generic device profile",
  "Connect your phone to detect its partition layout automatically, " +
    "or read the device guide before flashing."
));

const PROFILE_GROUPS: readonly ProfileGroupEntry[] = [
  fastbootGroup(
    [
      "akita", "bluejay", "cheetah", "husky", "lynx", "oriole", "panther",
      "raven", "shiba", "tokay", "caiman", "komodo", "felix", "tangorpro",
    ],
    PARTS_VENDOR_BOOT,
    { recoveryEntry: "manual-keys", recoveryEntryHint: PIXEL_RECOVERY_HINT }
  ),
  fastbootGroup(["frankel", "blazer", "mustang"], PARTS_VENDOR_BOOT, {
    recoveryEntry: "manual-keys",
    recoveryEntryHint: PIXEL_RECOVERY_HINT,
    notes: [makeNote(
      "pixel10-external-vendor-boot", "info", "External vendor_boot image",
      "If vendor_boot.img is not listed on the CDN, obtain it from the device " +
        "installation guide and flash it in Local Package mode."
    )],
  }),
  fastbootGroup(["alioth", "munch"], PARTS_VENDOR_BOOT),
  fastbootGroup(["Galaxian"], PARTS_VENDOR_BOOT_ALL, {
    supportsWipeSuper: true, wipeSuperRecommendedFromStock: true,
    recoveryEntryHint: BOOTLOADER_SLOT_ALL_HINT,
    notes: [makeNote(
      "galaxian-wipe-super", "info", "Wipe super when migrating from stock",
      "Enable Wipe Super (super_empty.img) to install AxionOS from stock firmware."
    )],
  }),
  fastbootGroup(["LG8n", "LH7n"], PARTS_VENDOR_BOOT_ALL, {
    recoveryEntryHint: BOOTLOADER_SLOT_ALL_HINT,
  }),
  fastbootGroup(["X6880", "X6882"], PARTS_VENDOR_BOOT_ALL, {
    recoveryEntryHint: BOOTLOADER_SLOT_ALL_HINT,
    notes: [makeNote(
      "infinix-error5-clean-flash", "info", "Non-AOSP recovery behavior",
      "Non-AOSP recoveries may display 'Error applying update: 5' during sideloading " +
        "and do not support updates without wiping data; perform a clean flash instead."
    )],
  }),
  fastbootGroup(["Pong", "instantnoodle", "instantnoodlep"], PARTS_RECOVERY),
  fastbootGroup(["kebab", "lemonades"], PARTS_RECOVERY, {
    notes: [makeNote(
      "stock14-firmware-required", "warning", "Stock Android 14 firmware required",
      "Ensure your device is updated to stock Android 14 base firmware before clean " +
        "flashing AxionOS."
    )],
  }),
  fastbootGroup(["miatoll", "surya", "sweet"], PARTS_RECOVERY_A_ONLY, {
    topology: "a-only-dynamic",
  }),
  fastbootGroup(["lancelot", "merlinx"], PARTS_RECOVERY_A_ONLY, {
    topology: "a-only-dynamic",
    notes: [makeNote(
      "stock125-firmware-base", "info", "Stock 12.5 base firmware required",
      "Flash stock 12.5 base firmware before you install AxionOS on this device."
    )],
  }),
  fastbootGroup(["rubyx"], parts(["boot"])),
  fastbootGroup(["duchamp", "vili"], PARTS_BOOT_VENDOR_BOOT),
  fastbootGroup(["Pacman", "PacmanPro"], PARTS_BOOT_VENDOR_BOOT, {
    supportsWipeSuper: true, wipeSuperRecommendedFromStock: true,
    notes: [makeNote(
      "pacman-wipe-super", "info", "Wipe super when migrating from stock",
      "Enable Wipe Super (super_empty.img) when clean flashing from stock firmware."
    )],
  }),
  fastbootGroup(["rodin"], PARTS_BOOT_VENDOR_BOOT, {
    recoveryEntry: "fastboot-reboot-keys",
    recoveryEntryHint:
      "Run fastboot reboot and immediately hold Volume Up until Recovery Mode appears.",
    notes: [makeNote(
      "rodin-reboot-volup", "info", "Manual Volume Up recovery entry",
      "After flashing boot and vendor_boot, run fastboot reboot and hold Volume Up " +
        "immediately to enter recovery."
    )],
  }),
  fastbootGroup(["xaga"], PARTS_BOOT_VENDOR_BOOT, {
    recoveryEntry: "manual-keys",
    recoveryEntryHint:
      "Do NOT run fastboot reboot recovery. Hold Power + Volume Up until the device " +
      "boots into Recovery Mode.",
    notes: [makeNote(
      "xaga-no-fastboot-reboot-recovery", "critical", "Do not run fastboot reboot recovery",
      "fastboot reboot recovery is broken on xaga. Hold Power + Volume Up manually " +
        "from bootloader mode until Recovery Mode loads."
    )],
  }),
  fastbootGroup(["mumba"], parts(["recovery", "vendor_boot"]), {
    notes: [makeNote(
      "mumba-copy-partitions", "critical", "Run copy-partitions before you install ROM",
      "You MUST sideload copy-partitions-20220613-signed.zip in recovery before " +
        "sideloading AxionOS to prevent a hard-brick."
    )],
  }),
  fastbootGroup(["bangkk", "fogos", "haydn", "cancunf", "Tetris"], PARTS_BOOT_VENDOR_DTBO),
  fastbootGroup(["nabu", "pipa"], PARTS_XIAOMI_AB_SUFFIX, {
    notes: [makeNote(
      "xiaomi-ab-suffix-targets", "info", "Dual-slot _ab partition targets",
      "This bootloader flashes both slots using boot_ab, dtbo_ab, and vendor_boot_ab " +
        "partition names."
    )],
  }),
  fastbootGroup(["lemonade", "lemonadep"], PARTS_ONEPLUS_VBMETA, {
    notes: [makeNote(
      "oneplus9-firmware-sideload", "warning", "Sideload required firmware first",
      "Sideload the required stock firmware zip in recovery before sideloading the " +
        "AxionOS ROM package."
    )],
  }),
  fastbootGroup(["giulia"], PARTS_BOOT_INIT_REC_VENDOR, { notes: [DUAL_SLOT_MATCH_NOTE] }),
  fastbootGroup(["giuliac"], PARTS_BOOT_INIT_REC_VENDOR, {
    supportsWipeSuper: true, wipeSuperRecommendedFromStock: true,
    notes: [
      DUAL_SLOT_MATCH_NOTE,
      makeNote(
        "giuliac-wipe-super", "info", "Wipe super when migrating from stock",
        "Enable Wipe Super (super_empty.img) when clean flashing from stock firmware."
      ),
    ],
  }),
  fastbootGroup(
    [
      "macan", "macanc", "onyx", "peridot", "uke", "dodge",
      "fuxi", "marble", "mondrian", "redwood", "tanzanite",
    ],
    PARTS_FULL_FIVE_IMAGE
  ),
  recOnlyGroup(
    ["a52sxq"], "samsung-recovery-only",
    [makeNote(
      "samsung-no-fastboot", "critical", "Samsung Download Mode does not support Fastboot",
      "Flash custom recovery externally via Odin or Heimdall, boot into custom " +
        "recovery, use ADB Sideload, and Format Data twice on a clean flash."
    )],
    { supportsFastboot: false, recoveryEntryHint: SAMSUNG_RECOVERY_HINT }
  ),
  recOnlyGroup(["RM6785"], "a-only-dynamic", [makeNote(
    "rm6785-f2fs-required", "warning", "F2FS required on Data and Cache",
    "Format both Data and Cache partitions as F2FS in custom recovery before flashing AxionOS."
  )]),
  recOnlyGroup(["raphael"], "a-only-dynamic", [makeNote(
    "raphael-retrofit-f2fs", "warning", "Retrofit dynamic partitions and F2FS required",
    "Install the legacy-to-retrofit dynamic partitions package when migrating from " +
      "legacy ROMs and format Data and Cache as F2FS."
  )]),
  recOnlyGroup(["bitra", "spartan"], "a-only-dynamic"),
  recOnlyGroup(["blossom"], "a-only-legacy", [makeNote(
    "blossom-variant-stock125", "warning", "Variant-specific stock 12.5 firmware required",
    "Flash the exact stock 12.5 firmware matching your hardware variant (dandelion, " +
      "cattail, angelica, angelican, or angelicain)."
  )]),
  recOnlyGroup(
    ["begonia", "even", "lavender", "r5x", "violet", "beryllium", "X01BD", "Mi8937_4_19"],
    "a-only-legacy"
  ),
  recOnlyGroup(["avicii"], "ab-vab"),
  recOnlyGroup(["garnet"], "ab-vab", [makeNote(
    "garnet-region-firmware", "warning", "Region firmware required",
    "Flash the stock firmware matching your device region in recovery before " +
      "you install AxionOS."
  )]),
  recOnlyGroup(["oscaro"], "ab-vab", [makeNote(
    "oscaro-slot-switch-gapps", "warning", "Switch active slot before GApps",
    "Reboot recovery or switch the active slot in recovery after flashing the ROM " +
      "before sideloading GApps or a custom kernel."
  )]),
  recOnlyGroup(["S666LN"], "ab-vab", [makeNote(
    "s666ln-reboot-recovery-gapps", "warning", "Reboot recovery before Vanilla GApps",
    "On Vanilla builds, reboot back into recovery after flashing the ROM before " +
      "sideloading GApps."
  )]),
];

function buildProfile(codename: string, spec: ProfileSpecInput): DeviceFlashProfile {
  const isDynamic =
    spec.topology === "ab-vab" ||
    spec.topology === "ab-dynamic" ||
    spec.topology === "a-only-dynamic" ||
    spec.topology === "samsung-recovery-only";
  return {
    codename,
    topology: spec.topology,
    supportsFastboot: spec.supportsFastboot ?? true,
    supportsDynamicPartitions: isDynamic,
    supportsVirtualAb: spec.topology === "ab-vab",
    bootstrapPartitions: (spec.bootstrapPartitions ?? []).map((p) => ({ ...p })),
    supportsWipeSuper: spec.supportsWipeSuper ?? false,
    wipeSuperRecommendedFromStock: spec.wipeSuperRecommendedFromStock ?? false,
    recoveryEntry: spec.recoveryEntry,
    recoveryEntryHint: spec.recoveryEntryHint,
    notes: (spec.notes ?? []).map((n) => ({ ...n })),
    source: "registry",
  };
}

function createProfileRegistry(): ReadonlyMap<string, ProfileEntry> {
  const registry = new Map<string, ProfileEntry>();
  for (const group of PROFILE_GROUPS) {
    for (const codename of group.codenames) {
      const key = codename.toLowerCase();
      if (registry.has(key)) {
        throw new Error(`Duplicate device profile codename: ${codename}`);
      }
      registry.set(key, { codename, spec: group.spec });
    }
  }
  return registry;
}

const PROFILE_REGISTRY = createProfileRegistry();

const TOPOLOGY_LABELS: Readonly<Record<DeviceTopologyType, string>> = {
  "ab-vab": "Virtual A/B",
  "ab-dynamic": "A/B (Dynamic)",
  "ab-legacy": "A/B (Legacy)",
  "a-only-dynamic": "A-Only (Dynamic)",
  "a-only-legacy": "A-Only (Legacy)",
  "samsung-recovery-only": "Samsung (Custom Recovery)",
  unknown: "Unknown layout",
};

export function formatTopologyLabel(topology: DeviceTopologyType): string {
  return Object.prototype.hasOwnProperty.call(TOPOLOGY_LABELS, topology)
    ? TOPOLOGY_LABELS[topology]
    : TOPOLOGY_LABELS.unknown;
}

export function getDeviceFlashProfile(codename: string): DeviceFlashProfile {
  const trimmed = codename.trim();
  const entry = PROFILE_REGISTRY.get(trimmed.toLowerCase());
  if (entry) {
    return buildProfile(entry.codename, entry.spec);
  }
  return {
    codename: trimmed,
    topology: "unknown",
    supportsFastboot: true,
    supportsDynamicPartitions: true,
    supportsVirtualAb: false,
    bootstrapPartitions: [],
    supportsWipeSuper: false,
    wipeSuperRecommendedFromStock: false,
    recoveryEntry: "recovery-only",
    recoveryEntryHint: RECOVERY_ONLY_HINT,
    notes: [{ ...GENERIC_FALLBACK_NOTE }],
    source: "generic-fallback",
  };
}

export function enrichFallbackProfileWithCdn(
  profile: DeviceFlashProfile,
  cdnPartitionImages: Readonly<Record<string, CdnFileEntry>>
): DeviceFlashProfile {
  if (
    profile.source !== "generic-fallback" ||
    !profile.supportsFastboot ||
    profile.bootstrapPartitions.length > 0
  ) {
    return profile;
  }
  const bootstrapPartitions: BootstrapPartitionSpec[] = [];
  for (const partition of FALLBACK_BOOTSTRAP_ORDER) {
    if (Object.prototype.hasOwnProperty.call(cdnPartitionImages, partition)) {
      bootstrapPartitions.push({
        partition,
        filename: cdnPartitionImages[partition].name,
        slotPolicy: "active",
      });
    }
  }
  const supportsWipeSuper =
    Object.prototype.hasOwnProperty.call(cdnPartitionImages, "super_empty");
  if (bootstrapPartitions.length === 0 && !supportsWipeSuper) {
    return profile;
  }
  return { ...profile, bootstrapPartitions, supportsWipeSuper };
}
