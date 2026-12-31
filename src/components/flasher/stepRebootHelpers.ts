// SPDX-License-Identifier: Apache-2.0
import type { QuickRebootTarget } from "@/components/flasher/flasherFallbackActions";
import type {
  DeviceFlashProfile, FlashStep, LiveDeviceInfo, UsbConnectionMode,
} from "@/lib/flasher/types";

export const STEP_REBOOT_LABELS: Readonly<Record<QuickRebootTarget, string>> = {
  bootloader: "Reboot to bootloader",
  fastboot: "Reboot to fastbootd",
  recovery: "Reboot to recovery",
  sideload: "Reboot to sideload",
  system: "Reboot to system",
};

const ALREADY_IN_REBOOT_MODE: Readonly<Record<QuickRebootTarget, UsbConnectionMode>> = {
  bootloader: "fastboot",
  fastboot: "fastbootd",
  recovery: "adb-recovery",
  sideload: "adb-sideload",
  system: "adb-device",
};

export function isStepRebootSupported(
  target: QuickRebootTarget,
  liveDevice: LiveDeviceInfo,
  profile: DeviceFlashProfile | null,
): boolean {
  const { mode, detectedTopology } = liveDevice;
  if (mode === "disconnected" || mode === "adb-sideload") {
    return false;
  }
  const profileFastboot = !profile ||
    (profile.supportsFastboot && profile.topology !== "samsung-recovery-only");
  const supportsFastboot = detectedTopology !== "samsung-recovery-only" && profileFastboot;
  if (!supportsFastboot && (target === "bootloader" || target === "fastboot")) {
    return false;
  }
  if ((mode === "fastboot" || mode === "fastbootd") && target === "sideload") {
    return false;
  }
  const entry = profile?.recoveryEntry;
  if (
    target === "recovery" &&
    mode === "fastboot" &&
    (entry === "manual-keys" || entry === "fastboot-reboot-keys")
  ) {
    return false;
  }
  return true;
}

function inferStepRebootCandidate(step: FlashStep): QuickRebootTarget | null {
  if (step.rebootTarget) {
    return step.rebootTarget === "sideload-auto-reboot" ? "sideload" : step.rebootTarget;
  }
  if (step.type === "complete") {
    return "system";
  }
  if (
    step.id === "enter-adb-sideload" ||
    step.id === "local-enter-sideload" ||
    step.id === "format-data-and-sideload"
  ) {
    return "sideload";
  }
  if (step.id === "manual-enter-recovery" || step.id === "manual-reboot-recovery-keys") {
    return "recovery";
  }
  if (step.requiredUsbMode?.length === 1 && step.requiredUsbMode[0] === "fastbootd") {
    return "fastboot";
  }
  return null;
}

export function resolveStepRebootTarget(
  step: FlashStep,
  liveDevice: LiveDeviceInfo | null,
  profile: DeviceFlashProfile | null,
): QuickRebootTarget | null {
  if (!liveDevice || liveDevice.mode === "disconnected") {
    return null;
  }
  const target = inferStepRebootCandidate(step);
  if (!target || liveDevice.mode === ALREADY_IN_REBOOT_MODE[target]) {
    return null;
  }
  return isStepRebootSupported(target, liveDevice, profile) ? target : null;
}
