// SPDX-License-Identifier: Apache-2.0
"use client";

import { Smartphone } from "lucide-react";

interface PhoneMascotGraphicProps {
  connected: boolean;
}

export function PhoneMascotGraphic({ connected }: PhoneMascotGraphicProps) {
  const toneClass = connected ? "opacity-95" : "opacity-55";
  return (
    <div
      data-phone-mascot={connected ? "connected" : "disconnected"}
      aria-hidden="true"
      className={`flex h-full w-full items-center justify-center rounded-2xl border border-white/10 bg-[var(--color-flasher-surface)] select-none ${toneClass}`}
    >
      <Smartphone
        className="h-14 w-14 text-[var(--color-axion-accent)]"
        strokeWidth={1.5}
        aria-hidden="true"
      />
    </div>
  );
}
