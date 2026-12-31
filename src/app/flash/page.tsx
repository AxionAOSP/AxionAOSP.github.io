// SPDX-License-Identifier: Apache-2.0
import type { Metadata } from "next";
import { Suspense } from "react";
import WebFlasherWorkbench from "@/components/flasher/WebFlasherWorkbench";
import { fetchOfficialDevices } from "@/lib/flasher/catalog";
import { CONTROL_CHAR_PATTERN, FORBIDDEN_KEYS } from "@/lib/flasher/otaMatch";
import type { OfficialDeviceSummary } from "@/lib/flasher/types";

export const revalidate = 3600;

export const metadata: Metadata = {
  title: "Web Installer | Axion OS",
  description:
    "Install or update AxionOS on your phone from your browser over USB.",
};

const MAIN_CLASS =
  "min-h-screen bg-[var(--color-axion-bg)] pt-24 pb-20 px-4 sm:px-6 relative overflow-x-clip";
const CARD_SKELETON = "rounded-2xl bg-[var(--color-flasher-card)] border border-white/10";
const DEVICE_IMAGES_URL =
  "https://raw.githubusercontent.com/AxionAOSP/AxionAOSP.github.io/main_bk/device_images.json";
const DEVICE_IMAGES_TIMEOUT_MS = 10000;

function toSafeHttpsImageUrl(rawUrl: unknown): string | null {
  const trimmed = typeof rawUrl === "string" && !CONTROL_CHAR_PATTERN.test(rawUrl)
    ? rawUrl.trim()
    : "";
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && parsed.hostname && !parsed.username && !parsed.password
      ? parsed.href : null;
  } catch {
    return null;
  }
}

function parseDeviceImagesPayload(payload: unknown): Record<string, string> {
  if (typeof payload !== "object" || payload === null || !("devices" in payload) ||
    !Array.isArray(payload.devices)) {
    return {};
  }
  const images: Record<string, string> = {};
  for (const entry of payload.devices) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const codename = "codename" in entry && typeof entry.codename === "string"
      ? entry.codename.trim() : "";
    const imageUrl = "imageUrl" in entry ? toSafeHttpsImageUrl(entry.imageUrl) : null;
    if (!codename || !imageUrl || FORBIDDEN_KEYS.has(codename.toLowerCase())) {
      continue;
    }
    images[codename] = imageUrl;
  }
  return images;
}

async function loadInitialDevices(): Promise<OfficialDeviceSummary[]> {
  try {
    return await fetchOfficialDevices();
  } catch {
    return [];
  }
}

async function loadInitialDeviceImages(): Promise<Record<string, string>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEVICE_IMAGES_TIMEOUT_MS);
  try {
    const response = await fetch(DEVICE_IMAGES_URL, { signal: controller.signal });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return {};
    }
    return parseDeviceImagesPayload(await response.json());
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

function FlasherWorkbenchSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading Web Installer"
      className="animate-pulse motion-reduce:animate-none space-y-6"
    >
      <span className="sr-only">Loading Web Installer...</span>
      <div aria-hidden="true">
        <div className="h-9 w-56 rounded-lg bg-white/[0.06]" />
      </div>
      <div aria-hidden="true" className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-8 space-y-6">
          <div className={`h-80 ${CARD_SKELETON}`} />
          <div className={`h-72 ${CARD_SKELETON}`} />
        </div>
        <div className="order-first lg:order-last lg:col-span-4">
          <div className={`h-96 ${CARD_SKELETON}`} />
        </div>
      </div>
    </div>
  );
}

export default async function FlashPage() {
  const [devices, deviceImages] = await Promise.all([
    loadInitialDevices(), loadInitialDeviceImages(),
  ]);
  return (
    <main className={MAIN_CLASS}>
      <div className="max-w-7xl mx-auto">
        <Suspense fallback={<FlasherWorkbenchSkeleton />}>
          <WebFlasherWorkbench initialDevices={devices} initialDeviceImages={deviceImages} />
        </Suspense>
      </div>
    </main>
  );
}
