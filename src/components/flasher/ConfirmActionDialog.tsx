// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useId, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Power } from "lucide-react";
import {
  M3E_PILL_DESTRUCTIVE_CLASS, M3E_PILL_PRIMARY_CLASS, M3E_PILL_TONAL_CLASS,
} from "@/components/flasher/m3eButtonGroup";

export interface ConfirmActionDialogProps {
  open: boolean;
  title: string;
  summary: string;
  deviceName: string;
  confirmLabel: string;
  tone?: "destructive" | "primary";
  onConfirm: () => void;
  onCancel: () => void;
}

const emptySubscribe = () => () => {};
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (n): n is HTMLElement =>
      n instanceof HTMLElement && !n.hasAttribute("disabled") && !n.hasAttribute("hidden") &&
      n.getAttribute("tabindex") !== "-1" && !n.inert
  );
}

function handleDialogTabKey(event: KeyboardEvent, dialog: HTMLElement): void {
  const focusables = getFocusableElements(dialog);
  if (focusables.length === 0) {
    event.preventDefault();
    dialog.focus();
    return;
  }
  const active = document.activeElement;
  const idx = active instanceof HTMLElement ? focusables.indexOf(active) : -1;
  if (event.shiftKey && idx <= 0) {
    event.preventDefault();
    focusables[focusables.length - 1].focus();
  } else if (!event.shiftKey && (idx === -1 || idx === focusables.length - 1)) {
    event.preventDefault();
    focusables[0].focus();
  }
}

function markSiblingsInert(portalRoot: HTMLElement | null): HTMLElement[] {
  if (!portalRoot) {
    return [];
  }
  const marked: HTMLElement[] = [];
  for (const child of Array.from(document.body.children)) {
    if (child === portalRoot || !(child instanceof HTMLElement) || child.inert || child.hasAttribute("inert")) {
      continue;
    }
    child.inert = true;
    child.setAttribute("inert", "");
    marked.push(child);
  }
  return marked;
}

function useModalDialogLifecycle(active: boolean, onCancel: () => void) {
  const portalRootRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const onCancelRef = useRef(onCancel);

  useEffect(() => {
    onCancelRef.current = onCancel;
  }, [onCancel]);

  useEffect(() => {
    if (!active) {
      return;
    }
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const inertSiblings = markSiblingsInert(portalRootRef.current);
    (cancelButtonRef.current ?? dialogRef.current)?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCancelRef.current();
        return;
      }
      const isPlainTab = event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey;
      if (isPlainTab && dialogRef.current) {
        handleDialogTabKey(event, dialogRef.current);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
      for (const element of inertSiblings) {
        element.inert = false;
        element.removeAttribute("inert");
      }
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [active]);
  return { portalRootRef, dialogRef, cancelButtonRef };
}

const DIALOG_PANEL_CLASS =
  "relative z-10 w-full max-w-md max-h-[calc(100dvh-2rem)] overflow-y-auto rounded-2xl border " +
  "border-[var(--color-axion-border)] bg-[var(--color-axion-bg)] p-6 shadow-2xl space-y-5";
const DIALOG_ICON_CLASS =
  "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-500/15 text-red-300";
const PRIMARY_ICON_CLASS =
  "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl " +
  "bg-[var(--color-flasher-primary)]/15 text-[var(--color-flasher-primary)]";

export function ConfirmActionDialog(props: ConfirmActionDialogProps) {
  const { open, onCancel } = props;
  const active = useSyncExternalStore(emptySubscribe, () => true, () => false) && open;
  const idPrefix = useId();
  const { portalRootRef, dialogRef, cancelButtonRef } = useModalDialogLifecycle(active, onCancel);
  if (!active) {
    return null;
  }
  const isPrimary = props.tone === "primary";
  const Icon = isPrimary ? Power : AlertTriangle;
  const iconClass = isPrimary ? PRIMARY_ICON_CLASS : DIALOG_ICON_CLASS;
  const confirmClass = isPrimary ? M3E_PILL_PRIMARY_CLASS : M3E_PILL_DESTRUCTIVE_CLASS;
  const [titleId, deviceId, summaryId] =
    [`${idPrefix}-title`, `${idPrefix}-device`, `${idPrefix}-summary`];
  return createPortal(
    <div ref={portalRootRef} data-lenis-prevent
      className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div className="fixed inset-0 bg-black/75 backdrop-blur-sm" onClick={onCancel}
        aria-hidden="true" />
      <div ref={dialogRef} role="alertdialog" aria-modal="true" aria-labelledby={titleId}
        aria-describedby={`${deviceId} ${summaryId}`} tabIndex={-1} className={DIALOG_PANEL_CLASS}>
        <div className="flex items-center gap-3.5">
          <div className={iconClass}><Icon className="h-5 w-5" aria-hidden="true" /></div>
          <h2 id={titleId} className="min-w-0 text-lg font-semibold text-white leading-snug">
            {props.title}</h2>
        </div>
        <div id={deviceId}
          className="rounded-xl bg-white/[0.04] px-4 py-3 flex items-center justify-between gap-3">
          <span className="shrink-0 text-xs font-medium text-white/70">Device</span>
          <span title={props.deviceName}
            className="min-w-0 text-sm font-semibold text-white truncate">{props.deviceName}</span>
        </div>
        <p id={summaryId} className="text-base leading-relaxed text-white/85">{props.summary}</p>
        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2.5 pt-1">
          <button ref={cancelButtonRef} type="button" onClick={onCancel}
            className={M3E_PILL_TONAL_CLASS}>Cancel</button>
          <button type="button" onClick={props.onConfirm}
            className={confirmClass}>{props.confirmLabel}</button>
        </div>
      </div>
    </div>, document.body);
}
