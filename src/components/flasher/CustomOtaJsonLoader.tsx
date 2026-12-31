// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useId, useRef, useState, type SyntheticEvent } from "react";
import { ChevronDown, Link2, Loader2 } from "lucide-react";
import {
  M3E_GROUP_2_CLASS, M3E_PILL_TONAL_CLASS, m3eConnectedSegmentClass,
} from "@/components/flasher/m3eButtonGroup";
import { fetchOtaJson, validateHttpsOtaUrl } from "@/lib/flasher/customOtaUrl";
import { formatBytes } from "@/lib/flasher/formatBytes";
import type { FlashMode, OtaReleaseEntry } from "@/lib/flasher/types";

export interface CustomOtaJsonLoaderProps {
  selectedDeviceCodename: string | null;
  customReleaseOverride: OtaReleaseEntry | null;
  onCustomReleaseChange: (release: OtaReleaseEntry | null) => void;
  onSwitchToMode: (mode: FlashMode) => void;
  disabled: boolean;
}

const DEFAULT_URL_ERROR = "Enter a valid HTTPS release JSON URL.";
const DEFAULT_FETCH_ERROR = "Could not load the release JSON URL.";

const FOCUS_RING_CLASS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--color-flasher-primary)]";
const BUTTON_BASE_CLASS =
  "transition-colors motion-reduce:transition-none cursor-pointer disabled:opacity-50 " +
  `disabled:cursor-not-allowed ${FOCUS_RING_CLASS}`;
const TOGGLE_BUTTON_CLASS =
  "min-h-[44px] inline-flex items-center gap-2 rounded-lg text-sm font-medium " +
  `text-white/80 enabled:hover:text-white ${BUTTON_BASE_CLASS}`;
const URL_INPUT_CLASS =
  "w-full min-h-[44px] rounded-xl bg-[var(--color-axion-bg)] border border-white/15 pl-10 " +
  "pr-3 py-2 text-sm text-white placeholder:text-white/45 " +
  "focus-visible:outline-2 focus-visible:outline-[var(--color-flasher-primary)] " +
  "disabled:opacity-50";
const URL_ICON_CLASS =
  "w-4 h-4 text-white/50 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none";
const LOAD_BUTTON_CLASS = `${M3E_PILL_TONAL_CLASS} shrink-0`;
const ERROR_BOX_CLASS = "rounded-xl bg-red-500/[0.10] px-3.5 py-2.5 text-sm text-red-200";
const WRAP_NAME_CLASS = "wrap-anywhere";

function abortControllerRef(ref: { current: AbortController | null }): void {
  ref.current?.abort();
  ref.current = null;
}

function useCustomOtaLoader(
  disabled: boolean,
  deviceKey: string,
  onChange: (release: OtaReleaseEntry | null) => void,
) {
  const [jsonUrl, setJsonUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prevDisabled, setPrevDisabled] = useState(disabled);
  const [prevDeviceKey, setPrevDeviceKey] = useState(deviceKey);
  const [settleSeq, setSettleSeq] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const onChangeRef = useRef(onChange);

  if (prevDisabled !== disabled) {
    setPrevDisabled(disabled);
    if (disabled && loading) {
      setLoading(false);
    }
  }
  if (prevDeviceKey !== deviceKey) {
    setPrevDeviceKey(deviceKey);
    if (loading) {
      setLoading(false);
    }
    if (error !== null) {
      setError(null);
    }
  }

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    if (disabled) {
      abortControllerRef(abortRef);
    }
  }, [disabled]);

  useEffect(() => () => abortControllerRef(abortRef), [deviceKey]);

  const handleLoadJson = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || abortRef.current !== null) {
      return;
    }
    const validation = validateHttpsOtaUrl(jsonUrl);
    if (!validation.url) {
      setError(validation.error ?? DEFAULT_URL_ERROR);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    const result = await fetchOtaJson(validation.url, controller.signal);
    if (abortRef.current !== controller || controller.signal.aborted) {
      return;
    }
    abortRef.current = null;
    setLoading(false);
    setSettleSeq((seq) => seq + 1);
    if (result.release) {
      onChangeRef.current(result.release);
    } else {
      setError(result.error ?? DEFAULT_FETCH_ERROR);
    }
  };

  return { jsonUrl, setJsonUrl, loading, error, settleSeq, handleLoadJson };
}

function useDisclosure(
  override: OtaReleaseEntry | null,
  error: string | null,
  settleSeq: number,
): readonly [boolean, () => void] {
  const [expanded, setExpanded] = useState(Boolean(override || error));
  const [prev, setPrev] = useState({ override, error, settleSeq });
  if (prev.override !== override || prev.error !== error || prev.settleSeq !== settleSeq) {
    const shouldReopen =
      (override !== null && override !== prev.override) ||
      (error !== null && error !== prev.error) ||
      settleSeq !== prev.settleSeq;
    setPrev({ override, error, settleSeq });
    if (shouldReopen && !expanded) {
      setExpanded(true);
    }
  }
  return [expanded, () => setExpanded((open) => !open)];
}

interface LoadedCustomReleaseCardProps {
  release: OtaReleaseEntry;
  disabled: boolean;
  onClear: () => void;
  onSwitchToMode: (mode: FlashMode) => void;
}

function LoadedCustomReleaseCard(props: LoadedCustomReleaseCardProps) {
  const modeActions: ReadonlyArray<readonly [FlashMode, string]> = [
    ["ota-update", "Use for update"],
    ["clean", "Use for clean install"],
  ];
  return (
    <div className="rounded-xl bg-[var(--color-flasher-primary)]/12 px-4 py-3 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={`min-w-0 text-sm font-semibold text-white tabular-nums ${WRAP_NAME_CLASS}`}>
          Loaded: AxionOS {props.release.version} ({formatBytes(props.release.size)})
        </span>
        <button
          type="button"
          onClick={props.onClear}
          disabled={props.disabled}
          className={
            "min-h-[44px] sm:min-h-[36px] px-2.5 rounded-lg text-xs text-white/80 " +
            `enabled:hover:text-white ${BUTTON_BASE_CLASS}`
          }
        >
          Clear
        </button>
      </div>
      <p className={`font-mono text-xs text-white/85 ${WRAP_NAME_CLASS}`}>
        {props.release.filename}
      </p>
      <div className={`${M3E_GROUP_2_CLASS} w-full sm:w-auto sm:inline-grid`}>
        {modeActions.map(([target, label], index) => (
          <button
            key={target}
            type="button"
            onClick={() => props.onSwitchToMode(target)}
            disabled={props.disabled}
            className={m3eConnectedSegmentClass({
              index,
              count: modeActions.length,
              selected: false,
              responsiveGrid: "row",
            })}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function CustomOtaJsonLoader(props: CustomOtaJsonLoaderProps) {
  const errorId = useId();
  const panelId = useId();
  const deviceKey = props.selectedDeviceCodename ?? "";
  const { jsonUrl, setJsonUrl, loading, error, settleSeq, handleLoadJson } =
    useCustomOtaLoader(props.disabled, deviceKey, props.onCustomReleaseChange);
  const [expanded, toggleExpanded] = useDisclosure(props.customReleaseOverride, error, settleSeq);
  const isLocked = props.disabled || loading;
  const chevronClass = `w-4 h-4 shrink-0 transition-transform motion-reduce:transition-none ${
    expanded ? "rotate-180" : ""
  }`;
  return (
    <div className="pt-4 border-t border-white/[0.08] space-y-3">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        disabled={props.disabled}
        onClick={toggleExpanded}
        className={TOGGLE_BUTTON_CLASS}
      >
        <ChevronDown aria-hidden="true" className={chevronClass} />
        <span>Load custom release URL</span>
      </button>
      {expanded ? (
        <div id={panelId} className="space-y-3">
          <p className="text-sm text-white/75">Paste a link to an AxionOS release JSON file.</p>
          <form onSubmit={handleLoadJson} noValidate className="flex flex-col sm:flex-row gap-2.5">
            <div className="relative flex-1 min-w-0">
              <Link2 aria-hidden="true" className={URL_ICON_CLASS} />
              <input
                type="url"
                value={jsonUrl}
                disabled={isLocked}
                aria-label="Custom release JSON URL"
                onChange={(event) => setJsonUrl(event.target.value)}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
                placeholder="https://example.org/release.json"
                className={URL_INPUT_CLASS}
              />
            </div>
            <button type="submit" disabled={isLocked} className={LOAD_BUTTON_CLASS}>
              {loading ? (
                <Loader2
                  aria-hidden="true"
                  className="w-4 h-4 animate-spin motion-reduce:animate-none"
                />
              ) : null}
              <span>{loading ? "Loading..." : "Load"}</span>
            </button>
          </form>
          {error ? <p id={errorId} role="alert" className={ERROR_BOX_CLASS}>{error}</p> : null}
          {props.customReleaseOverride ? (
            <LoadedCustomReleaseCard
              release={props.customReleaseOverride}
              disabled={props.disabled}
              onClear={() => props.onCustomReleaseChange(null)}
              onSwitchToMode={props.onSwitchToMode}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
