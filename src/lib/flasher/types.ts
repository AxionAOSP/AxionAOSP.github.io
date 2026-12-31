// SPDX-License-Identifier: Apache-2.0

export type BuildFlavor = "GMS" | "VANILLA";

export type DeviceTopologyType =
  | "ab-vab"
  | "ab-dynamic"
  | "ab-legacy"
  | "a-only-dynamic"
  | "a-only-legacy"
  | "samsung-recovery-only"
  | "unknown";

export type SlotFlashPolicy = "active" | "all" | "a" | "b" | "ab-suffix" | "none";

export type RecoveryEntryMethod =
  | "fastboot-reboot-recovery"
  | "fastboot-reboot-keys"
  | "manual-keys"
  | "recovery-only";

export type UsbConnectionMode =
  | "disconnected"
  | "fastboot"
  | "fastbootd"
  | "adb-device"
  | "adb-recovery"
  | "adb-sideload";

export type FlashMode =
  | "clean"
  | "ota-update"
  | "cdn-snapshot"
  | "local-package";

export type PackageArtifactType =
  | "full-ota"
  | "delta-ota"
  | "dev-delta-ota"
  | "firmware-ota"
  | "fastboot-updatepackage"
  | "partition-image"
  | "unknown";

export interface OtaReleaseEntry {
  datetime: number;
  filename: string;
  id: string;
  romtype: string;
  size: number;
  url: string;
  version: string;
  pre_incremental?: string;
  delta_filename?: string;
  delta_id?: string;
  delta_size?: number;
  delta_url?: string;
  firmware_filename?: string;
  firmware_id?: string;
  firmware_size?: number;
  firmware_url?: string;
  firmware_partitions?: string[];
  firmware_is_delta?: boolean;
  firmware_pre_incremental?: string;
}

export interface CdnFileEntry {
  name: string;
  size: number;
  checksum: string;
  downloads: number;
  date: string;
  url: string;
  absoluteUrl: string;
  type: PackageArtifactType;
  flavor?: BuildFlavor;
  version?: string;
  partitionName?: string;
}

export interface OfficialDeviceSummary {
  codename: string;
  name: string;
  brand: string;
  status: string;
  maintainer_ids: string[];
  support_group?: string;
  images?: {
    banner?: string;
    banner_lower?: string;
    fallback?: string;
  };
  guide?: string;
  ota?: {
    gms?: string;
    vanilla?: string;
  };
  changelog?: string;
}

export interface BootstrapPartitionSpec {
  partition: string;
  filename: string;
  slotPolicy: SlotFlashPolicy;
  optional?: boolean;
}

export interface DeviceSafetyNote {
  id: string;
  severity: "warning" | "critical" | "info";
  title: string;
  detail: string;
}

export interface DeviceFlashProfile {
  codename: string;
  topology: DeviceTopologyType;
  supportsFastboot: boolean;
  supportsDynamicPartitions: boolean;
  supportsVirtualAb: boolean;
  bootstrapPartitions: BootstrapPartitionSpec[];
  supportsWipeSuper: boolean;
  wipeSuperRecommendedFromStock: boolean;
  recoveryEntry: RecoveryEntryMethod;
  recoveryEntryHint: string;
  notes: DeviceSafetyNote[];
  source: "registry" | "generic-fallback";
}

export interface LiveDeviceInfo {
  mode: UsbConnectionMode;
  serial: string;
  product: string;
  codename: string;
  bootloaderUnlocked: boolean | null;
  secure: boolean | null;
  maxDownloadSize: number;
  slotCount: number;
  currentSlot: "a" | "b" | null;
  isUserspace: boolean;
  hasDynamicPartitions: boolean | null;
  isVirtualAb: boolean | null;
  snapshotUpdateStatus: string | null;
  superPartitionName: string;
  installedVersion: string | null;
  installedDisplayVersion: string | null;
  installedFlavor: BuildFlavor | null;
  installedReleaseType: string | null;
  installedIncremental: string | null;
  installedBuildDateUtc: number | null;
  detectedTopology: DeviceTopologyType;
  rawProperties: Record<string, string>;
}

export interface OtaMatchEvaluation {
  eligibleForDelta: boolean;
  deltaAvailable: boolean;
  deltaReason: string;
  deltaSavingsBytes: number;
  hasFirmwareOta: boolean;
  isNewerThanInstalled: boolean | null;
  isFlavorMismatch: boolean;
  isMajorUpgrade: boolean;
  recommendedType: "delta-ota" | "full-ota";
  recommendedUrl: string;
  recommendedFilename: string;
  recommendedSize: number;
  recommendedMd5: string;
  fallbackFullUrl: string;
  fallbackFullFilename: string;
  fallbackFullSize: number;
  fallbackFullMd5: string;
}

export interface ZipOtaMetadata {
  preDevice: string[];
  preBuildIncremental: string | null;
  postBuildIncremental: string | null;
  postTimestamp: number | null;
  otaType: string | null;
  hasPayloadBin: boolean;
  payloadProperties: string[];
  hasFastbootInfo: boolean;
  fastbootInfoCommands: string[];
  androidInfoRequirements: Record<string, string[]>;
  imageEntries: string[];
}

export interface LocalPackageSelection {
  file: File;
  type: PackageArtifactType;
  partitionName?: string;
  metadata?: ZipOtaMetadata;
}

export interface DeviceReleaseBundle {
  device: OfficialDeviceSummary;
  profile: DeviceFlashProfile;
  gmsReleases: OtaReleaseEntry[];
  vanillaReleases: OtaReleaseEntry[];
  cdnFiles: CdnFileEntry[];
  cdnSnapshots: CdnFileEntry[];
  cdnDeltaPackages: CdnFileEntry[];
  cdnFirmwarePackages: CdnFileEntry[];
  cdnFastbootPackages: CdnFileEntry[];
  cdnPartitionImages: Record<string, CdnFileEntry>;
  cdnError: string | null;
}

export type PreFlightRecoveryAction =
  | "cancel-snapshot"
  | "fallback-full-ota"
  | "reboot-bootloader"
  | "reboot-recovery"
  | "reboot-sideload";

export interface PreFlightIssue {
  id: string;
  severity: "blocker" | "warning" | "info";
  title: string;
  detail: string;
  recoveryAction?: PreFlightRecoveryAction;
}

export type RebootTarget =
  | "bootloader"
  | "fastboot"
  | "recovery"
  | "sideload"
  | "sideload-auto-reboot"
  | "system";

export type FlashStepType =
  | "check-device"
  | "cancel-snapshot"
  | "download-artifact"
  | "verify-artifact"
  | "fastboot-flash"
  | "fastboot-wipe-super"
  | "fastboot-updatepackage"
  | "reboot-device"
  | "manual-checkpoint"
  | "adb-sideload"
  | "complete";

export interface FlashStep {
  id: string;
  type: FlashStepType;
  title: string;
  detail: string;
  requiredUsbMode?: UsbConnectionMode[];
  partition?: string;
  slotPolicy?: SlotFlashPolicy;
  artifactUrl?: string;
  artifactFilename?: string;
  artifactSize?: number;
  artifactMd5?: string;
  localFile?: File;
  rebootTarget?: RebootTarget;
  destructive?: boolean;
  fallbackStep?: {
    artifactUrl: string;
    artifactFilename: string;
    artifactSize: number;
    artifactMd5: string;
  };
}

export interface FlashPlan {
  deviceCodename: string;
  mode: FlashMode;
  topology: DeviceTopologyType;
  issues: PreFlightIssue[];
  steps: FlashStep[];
  cliCommands: string[];
  requiresDestructiveConfirm: boolean;
  destructiveSummary: string | null;
}

export type StepRuntimeStatus =
  | "pending"
  | "running"
  | "waiting-user"
  | "done"
  | "skipped"
  | "failed";

export interface TransferProgress {
  phase: string;
  transferredBytes: number;
  totalBytes: number;
  percent: number;
  bytesPerSecond: number;
  xferMultiplier?: number;
}

export interface LogEntry {
  id: number;
  timestamp: string;
  level: "info" | "warn" | "error" | "success";
  message: string;
}

export interface SparseHeader {
  magic: number;
  majorVersion: number;
  minorVersion: number;
  fileHeaderSize: number;
  chunkHeaderSize: number;
  blockSize: number;
  totalBlocks: number;
  totalChunks: number;
  imageChecksum: number;
}

export interface SparseChunk {
  type: number;
  outputBlocks: number;
  totalBytes: number;
  dataOffset: number;
  dataBytes: number;
}

export interface FastbootResponse {
  status: "OKAY" | "FAIL" | "DATA" | "INFO" | "TEXT";
  payload: string;
  dataLength?: number;
}

export interface AdbPacket {
  command: number;
  arg0: number;
  arg1: number;
  data: Uint8Array<ArrayBuffer>;
}
