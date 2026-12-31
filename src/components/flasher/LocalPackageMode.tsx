// SPDX-License-Identifier: Apache-2.0
"use client";

import {
  useEffect, useLayoutEffect, useRef, useState, type Dispatch, type DragEvent,
  type SetStateAction,
} from "react";
import { Loader2, Upload } from "lucide-react";
import { M3E_PILL_PRIMARY_CLASS } from "@/components/flasher/m3eButtonGroup";
import type { LocalPackageSelection } from "@/lib/flasher/types";
import {
  getPackagesSignature, inspectIncomingFiles, mergePackageSelections, updatePartitionSelection,
} from "./localPackageHelpers";
import { LocalPackageRow } from "./LocalPackageRow";

type StateSetter<T> = Dispatch<SetStateAction<T>>;

interface LocalPackageModeProps {
  localPackages: LocalPackageSelection[];
  onLocalPackagesChange: StateSetter<LocalPackageSelection[]>;
  disabled: boolean;
}

interface InspectLifecycle {
  mounted: boolean;
  seq: number;
}

interface InspectState {
  prevSig: string;
  prevDisabled: boolean;
  inspecting: boolean;
  error: string | null;
  pendingErrorAdditions: LocalPackageSelection[] | null;
}

interface DropzoneProps {
  disabled: boolean;
  inspecting: boolean;
  onFilesSelected: (files: FileList | File[]) => void;
}

interface IngestContext {
  disabled: boolean;
  lifecycle: InspectLifecycle;
  setView: StateSetter<InspectState>;
  onLocalPackagesChange: StateSetter<LocalPackageSelection[]>;
}

const ACCENT_TEXT_CLASS = "text-[var(--color-flasher-primary)]";
const BUTTON_BASE_CLASS =
  "transition-colors motion-reduce:transition-none cursor-pointer " +
  "disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 " +
  "focus-visible:outline-offset-2 focus-visible:outline-[var(--color-flasher-primary)]";
const PRIMARY_BUTTON_CLASS = `mt-4 ${M3E_PILL_PRIMARY_CLASS}`;
const CLEAR_BUTTON_CLASS =
  "min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-medium text-white/80 " +
  `enabled:hover:text-white enabled:hover:bg-white/[0.08] ${BUTTON_BASE_CLASS}`;
const STATUS_BANNER_CLASS = "text-sm text-white/80 rounded-xl bg-white/[0.04] px-4 py-3";
const ERROR_BANNER_CLASS =
  "text-sm text-amber-100 rounded-xl bg-amber-500/[0.10] px-4 py-3 wrap-anywhere";

const useIsomorphicLayoutEffect =
  typeof document !== "undefined" ? useLayoutEffect : useEffect;

function matchesPendingAddition(
  packages: readonly LocalPackageSelection[],
  pending: readonly LocalPackageSelection[] | null,
): boolean {
  return pending !== null && packages.some((item) => pending.includes(item));
}

function useDropzoneDrag(disabled: boolean, onFilesSelected: (files: FileList | File[]) => void) {
  const [dragging, setDragging] = useState(false);
  if (disabled && dragging) {
    setDragging(false);
  }
  return {
    dragging,
    onDragLeave: (e: DragEvent<HTMLDivElement>) => {
      const inside = typeof Node !== "undefined"
        && e.relatedTarget instanceof Node
        && e.currentTarget.contains(e.relatedTarget);
      if (!inside) setDragging(false);
    },
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = disabled ? "none" : "copy";
      setDragging(!disabled);
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragging(false);
      if (!disabled && e.dataTransfer?.files?.length) onFilesSelected(e.dataTransfer.files);
    },
  };
}

function LocalPackageDropzone({ disabled, inspecting, onFilesSelected }: DropzoneProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const inputDisabled = disabled || inspecting;
  const { dragging, ...dragHandlers } = useDropzoneDrag(inputDisabled, onFilesSelected);
  const toneClass = dragging && !inputDisabled
    ? "border-[var(--color-flasher-primary)] bg-[var(--color-flasher-primary)]/10"
    : "border-white/20 bg-[var(--color-axion-bg)]";

  return (
    <div
      {...dragHandlers}
      className={`rounded-xl border border-dashed p-6 text-center transition-colors motion-reduce:transition-none ${toneClass}`}
    >
      <input
        ref={fileInputRef}
        type="file" multiple accept=".zip,.img" disabled={inputDisabled}
        tabIndex={-1} aria-hidden="true" className="sr-only"
        onChange={(e) => {
          if (!inputDisabled && e.target.files?.length) {
            onFilesSelected(e.target.files);
            e.target.value = "";
          }
        }}
      />
      <Upload aria-hidden="true" className={`w-6 h-6 mx-auto mb-2.5 ${ACCENT_TEXT_CLASS}`} />
      <h3 className="text-base font-semibold text-white">
        Drop .zip or .img files here
      </h3>
      <p className="text-sm text-white/75 mt-1 max-w-lg mx-auto">
        ROM zips, updates, firmware, fastboot zips, or partition images.
      </p>
      <button
        type="button" disabled={inputDisabled} className={PRIMARY_BUTTON_CLASS}
        onClick={() => fileInputRef.current?.click()}
      >
        {inspecting ? (
          <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin motion-reduce:animate-none" />
        ) : null}
        <span>{inspecting ? "Reading file..." : "Choose files"}</span>
      </button>
    </div>
  );
}

async function ingestLocalPackageFiles(
  fileList: FileList | File[],
  ctx: IngestContext,
): Promise<void> {
  const incoming = Array.from(fileList);
  if (ctx.disabled || incoming.length === 0) return;

  const { lifecycle, setView } = ctx;
  const seq = (lifecycle.seq += 1);
  setView((cur) => ({ ...cur, inspecting: true, error: null, pendingErrorAdditions: null }));

  try {
    const isStale = () => !lifecycle.mounted || lifecycle.seq !== seq;
    const [additions, errors] = await inspectIncomingFiles(incoming, isStale);
    if (isStale()) return;
    if (errors.length > 0) {
      const pending = additions.length > 0 ? additions : null;
      setView((cur) => ({ ...cur, error: errors.join(" "), pendingErrorAdditions: pending }));
    }
    if (additions.length > 0) {
      ctx.onLocalPackagesChange((prev) => mergePackageSelections(prev, additions));
    }
  } finally {
    if (lifecycle.mounted && lifecycle.seq === seq) {
      setView((cur) => ({ ...cur, inspecting: false }));
    }
  }
}

function useInspectLifecycleRef(disabled: boolean) {
  const lifecycleRef = useRef<InspectLifecycle>({ mounted: true, seq: 0 });
  useIsomorphicLayoutEffect(() => {
    const state = lifecycleRef.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
      state.seq += 1;
    };
  }, []);
  useIsomorphicLayoutEffect(() => {
    if (disabled) lifecycleRef.current.seq += 1;
  }, [disabled]);
  return lifecycleRef;
}

function useLocalPackageIngestion(props: LocalPackageModeProps) {
  const { localPackages, onLocalPackagesChange, disabled } = props;
  const pkgSig = getPackagesSignature(localPackages);
  const [view, setView] = useState<InspectState>({
    prevSig: pkgSig, prevDisabled: disabled, inspecting: false, error: null,
    pendingErrorAdditions: null,
  });
  const lifecycleRef = useInspectLifecycleRef(disabled);

  const hasPendingAddition = matchesPendingAddition(localPackages, view.pendingErrorAdditions);

  if (view.prevSig !== pkgSig || view.prevDisabled !== disabled || hasPendingAddition) {
    setView((cur) => {
      const sigChanged = cur.prevSig !== pkgSig;
      const matchedPending = matchesPendingAddition(localPackages, cur.pendingErrorAdditions);
      return {
        prevSig: pkgSig, prevDisabled: disabled,
        inspecting: disabled ? false : cur.inspecting,
        error: sigChanged && !matchedPending ? null : cur.error,
        pendingErrorAdditions: sigChanged || matchedPending ? null : cur.pendingErrorAdditions,
      };
    });
  }

  const resetStatus = (cancelInFlight: boolean) => {
    if (cancelInFlight) lifecycleRef.current.seq += 1;
    setView((cur) => ({
      ...cur, inspecting: cancelInFlight ? false : cur.inspecting,
      error: null, pendingErrorAdditions: null,
    }));
  };

  const isInspecting = view.inspecting && !disabled;
  const onFilesSelected = (files: FileList | File[]) => {
    if (disabled || isInspecting) return;
    void ingestLocalPackageFiles(files, {
      disabled, lifecycle: lifecycleRef.current, setView, onLocalPackagesChange,
    });
  };

  return { isInspecting, inspectError: view.error, resetStatus, onFilesSelected };
}

function renderStagedSection(
  { localPackages, disabled, onLocalPackagesChange }: LocalPackageModeProps,
  onResetStatus: (cancelInFlight: boolean) => void,
) {
  const onPartitionChange = (filename: string, value: string) => {
    if (!disabled) onLocalPackagesChange((prev) => updatePartitionSelection(prev, filename, value));
  };
  const onRemove = (filename: string) => {
    if (disabled) return;
    onResetStatus(false);
    onLocalPackagesChange((prev) => prev.filter((entry) => entry.file.name !== filename));
  };
  const onClearAll = () => {
    if (disabled) return;
    onResetStatus(true);
    onLocalPackagesChange([]);
  };
  return (
    <div className="rounded-xl bg-[var(--color-axion-bg)] divide-y divide-white/[0.08]">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <h3 className="text-sm font-semibold text-white tabular-nums">
          Selected files ({localPackages.length})
        </h3>
        <button
          type="button" disabled={disabled} className={CLEAR_BUTTON_CLASS} onClick={onClearAll}
        >
          Clear all
        </button>
      </div>
      {localPackages.map((item) => (
        <LocalPackageRow
          key={item.file.name} item={item} disabled={disabled}
          onPartitionChange={onPartitionChange} onRemove={onRemove}
        />
      ))}
    </div>
  );
}

export function LocalPackageMode(props: LocalPackageModeProps) {
  const { localPackages, disabled } = props;
  const ingestion = useLocalPackageIngestion(props);
  return (
    <div className="space-y-4">
      <LocalPackageDropzone
        disabled={disabled} inspecting={ingestion.isInspecting}
        onFilesSelected={ingestion.onFilesSelected}
      />
      {ingestion.isInspecting && (
        <p role="status" aria-live="polite" className={STATUS_BANNER_CLASS}>
          Reading file details...
        </p>
      )}
      {ingestion.inspectError && (
        <p role="alert" className={ERROR_BANNER_CLASS}>{ingestion.inspectError}</p>
      )}
      {localPackages.length > 0 && renderStagedSection(props, ingestion.resetStatus)}
    </div>
  );
}

export default LocalPackageMode;
