// SPDX-License-Identifier: Apache-2.0
"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertCircle, Check, ChevronDown, ChevronUp, Copy, Terminal, Trash2 } from "lucide-react";
import type { LogEntry } from "@/lib/flasher/types";

const COPY_FEEDBACK_MS = 2000;
const FOCUS_RING = "focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--color-flasher-primary)]";
const BTN = `transition-colors motion-reduce:transition-none whitespace-nowrap cursor-pointer ${FOCUS_RING}`;
const TOGGLE_BTN = "min-h-11 shrink-0 inline-flex items-center gap-2 rounded-lg px-2 py-2 " +
  `text-sm leading-normal font-medium text-white hover:bg-white/[0.06] ${BTN}`;
const ACTION_BTN = "min-h-11 inline-flex items-center gap-1.5 rounded-lg bg-white/[0.08] px-3.5 " +
  `py-2 text-xs font-medium text-white hover:bg-white/[0.14] ${BTN}`;
const COUNT_PILL = "ml-1.5 rounded-full bg-white/[0.08] px-1.5 py-0.5 tabular-nums text-white/75";
const ERROR_COUNT_PILL =
  "ml-1.5 inline-flex items-center gap-1 rounded-full bg-red-500/15 px-1.5 py-0.5 " +
  "tabular-nums text-red-300";
const ACCENT_ICON = "shrink-0 text-[var(--color-flasher-primary)]";
const DRAWER_HEAD = "flex flex-wrap items-center justify-between gap-2";
const DRAWER_ACTIONS = "flex flex-wrap items-center gap-2";
const MONO_BOX = "rounded-xl p-4 font-mono text-xs leading-relaxed";
const LOG_TONES: Readonly<Record<LogEntry["level"], string>> = {
  error: "text-red-300",
  warn: "text-amber-300",
  success: "text-emerald-300",
  info: "text-white/85",
};

interface OperationLogConsoleProps {
  logs: LogEntry[];
  onClearLogs: () => void;
}
interface CopyLifecycle {
  timer: NodeJS.Timeout | number | null;
  mounted: boolean;
  seq: number;
}
interface DrawerSectionProps {
  title: string;
  count: number;
  icon?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
  countPillClass?: string;
  countHasError?: boolean;
  actions?: ReactNode;
  renderBody: (panelId: string) => ReactNode;
}

async function writeClipboardText(text: string): Promise<boolean> {
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (typeof clipboard?.writeText !== "function") {
    return false;
  }
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function clearCopyTimer(lifecycle: CopyLifecycle): void {
  if (lifecycle.timer !== null) {
    clearTimeout(lifecycle.timer);
    lifecycle.timer = null;
  }
}

function useCopyFeedback(payloadKey: string) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  if (copiedKey !== null && copiedKey !== payloadKey) {
    setCopiedKey(null);
  }
  const ref = useRef<CopyLifecycle>({ timer: null, mounted: true, seq: 0 });
  const reset = useCallback(() => {
    clearCopyTimer(ref.current);
    ref.current.seq += 1;
    setCopiedKey(null);
  }, []);
  useEffect(() => {
    const state = ref.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
      state.seq += 1;
      clearCopyTimer(state);
    };
  }, [payloadKey]);
  const copy = useCallback(async (text: string): Promise<void> => {
    const state = ref.current;
    clearCopyTimer(state);
    const req = state.seq + 1;
    state.seq = req;
    const ok = await writeClipboardText(text);
    if (!state.mounted || state.seq !== req) {
      return;
    }
    setCopiedKey(ok ? payloadKey : null);
    if (ok) {
      state.timer = setTimeout(() => {
        state.timer = null;
        if (state.mounted && state.seq === req) {
          setCopiedKey(null);
        }
      }, COPY_FEEDBACK_MS);
    }
  }, [payloadKey]);
  return { copied: payloadKey.length > 0 && copiedKey === payloadKey, copy, reset };
}

function CopyActionIcon({ copied }: { copied: boolean }) {
  const Icon = copied ? Check : Copy;
  return <Icon className={`h-3.5 w-3.5${copied ? " text-emerald-300" : ""}`} aria-hidden="true" />;
}

function DrawerSection(props: DrawerSectionProps) {
  const { title, count, icon, actions, renderBody } = props;
  const [localOpen, setLocalOpen] = useState(false);
  const open = props.open ?? localOpen;
  const onToggle = props.onToggle ?? (() => setLocalOpen((prev) => !prev));
  const pillCls = props.countPillClass ?? COUNT_PILL;
  const panelId = useId();
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <div className="border-t border-white/[0.08] pt-4 space-y-3">
      <div className={DRAWER_HEAD}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={onToggle}
          className={TOGGLE_BTN}
        >
          {icon}
          <span>
            {title}
            {count > 0 && (
              <>
                {" "}
                <span className={pillCls}>
                  {props.countHasError && (
                    <>
                      <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="sr-only">Error: </span>
                    </>
                  )}
                  {count}
                </span>
              </>
            )}
          </span>
          <Chevron className="h-4 w-4 shrink-0 text-white/70" aria-hidden="true" />
        </button>
        {open && actions}
      </div>
      {open && renderBody(panelId)}
    </div>
  );
}

export function CliCommandsDrawer({ commands }: { commands: string[] }) {
  const text = commands.join("\n");
  const { copied, copy } = useCopyFeedback(commands.length > 0 ? `${commands.length}:${text}` : "");
  if (commands.length === 0) {
    return null;
  }
  const icon = <Terminal aria-hidden="true" className={`h-4 w-4 ${ACCENT_ICON}`} />;
  const preCls = `${MONO_BOX} overflow-x-auto bg-black/45 text-white/90`;
  const actions = (
    <div className={DRAWER_ACTIONS}>
      <button
        type="button"
        aria-label={copied ? "Copied manual commands" : "Copy manual commands"}
        onClick={() => void copy(text)}
        className={ACTION_BTN}
      >
        <CopyActionIcon copied={copied} />
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
  return (
    <DrawerSection
      title="Manual commands"
      count={commands.length}
      icon={icon}
      actions={actions}
      renderBody={(id) => <pre id={id} className={preCls}><code>{text}</code></pre>}
    />
  );
}

function findLatestErrorId(logs: readonly LogEntry[]): number | null {
  for (let i = logs.length - 1; i >= 0; i -= 1) {
    if (logs[i].level === "error") {
      return logs[i].id;
    }
  }
  return null;
}

function OperationLogBody({ id, logs }: { id: string; logs: readonly LogEntry[] }) {
  return (
    <div
      id={id}
      role="log"
      aria-live="polite"
      data-lenis-prevent
      className={`${MONO_BOX} max-h-64 overflow-y-auto bg-black/50`}
    >
      {logs.length > 0 ? (
        <div className="space-y-1.5">
          {logs.map((entry) => (
            <div key={entry.id} className="flex items-start gap-2.5">
              <span className="shrink-0 tabular-nums text-white/65">{entry.timestamp}</span>
              <span className={`min-w-0 wrap-anywhere ${LOG_TONES[entry.level]}`}>
                {entry.message}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <span className="text-white/70">No logs yet.</span>
      )}
    </div>
  );
}

export function OperationLogConsole({ logs, onClearLogs }: OperationLogConsoleProps) {
  const latestErrorId = findLatestErrorId(logs);
  const [open, setOpen] = useState(false);
  const [seenErrorId, setSeenErrorId] = useState<number | null>(latestErrorId);
  if (latestErrorId !== seenErrorId) {
    setSeenErrorId(latestErrorId);
    if (latestErrorId !== null) {
      setOpen(true);
    }
  }
  const logText = useMemo(
    () => (open && logs.length > 0
      ? logs.map((e) => `[${e.timestamp}] [${e.level.toUpperCase()}] ${e.message}`).join("\n")
      : ""),
    [open, logs]
  );
  const { copied, copy, reset } = useCopyFeedback(logText);
  const actions = logs.length > 0 ? (
    <div className={DRAWER_ACTIONS}>
      <button
        type="button"
        aria-label={copied ? "Copied logs" : "Copy logs"}
        onClick={() => void copy(logText)}
        className={ACTION_BTN}
      >
        <CopyActionIcon copied={copied} />
        {copied ? "Copied" : "Copy"}
      </button>
      <button
        type="button"
        aria-label="Clear logs"
        onClick={() => {
          reset();
          onClearLogs();
        }}
        className={ACTION_BTN}
      >
        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
        Clear
      </button>
    </div>
  ) : null;
  const collapsedWithError = !open && latestErrorId !== null;
  return (
    <DrawerSection
      title="Logs"
      count={logs.length}
      open={open}
      onToggle={() => setOpen((prev) => !prev)}
      countPillClass={collapsedWithError ? ERROR_COUNT_PILL : COUNT_PILL}
      countHasError={collapsedWithError}
      actions={actions}
      renderBody={(id) => <OperationLogBody id={id} logs={logs} />}
    />
  );
}
