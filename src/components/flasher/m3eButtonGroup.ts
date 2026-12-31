// SPDX-License-Identifier: Apache-2.0
type M3eConnectedGridType = "2x2-to-4" | "grid-2" | "row";

interface M3eConnectedSegmentOptions {
  index: number;
  count: number;
  selected: boolean;
  responsiveGrid?: M3eConnectedGridType;
}

export const M3E_GROUP_2_CLASS = "grid grid-cols-2 gap-[2px]";
export const M3E_GROUP_4_CLASS = "grid grid-cols-2 sm:grid-cols-4 gap-[2px]";

const INTERACTIVE_BASE_CLASS =
  "min-h-12 inline-flex items-center justify-center text-sm text-center cursor-pointer " +
  "transition-[border-radius,background-color,color] ease-[cubic-bezier(0.2,0,0,1)] " +
  "motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-[var(--color-flasher-primary)] disabled:cursor-not-allowed";

const PRIMARY_STATE_CLASS =
  "bg-[var(--color-flasher-primary)] font-semibold text-[var(--color-flasher-on-primary)] " +
  "enabled:hover:bg-[var(--color-flasher-primary-hover)] " +
  "enabled:active:bg-[var(--color-flasher-primary-active)]";

const TONAL_STATE_CLASS =
  "bg-[var(--color-flasher-surface)] font-medium text-[var(--color-flasher-on-surface)] " +
  "enabled:hover:bg-[var(--color-flasher-surface-hover)] enabled:hover:text-white " +
  "enabled:active:bg-[var(--color-flasher-surface-active)] " +
  "disabled:bg-[var(--color-flasher-disabled-bg)]";

const PILL_BASE_CLASS =
  `${INTERACTIVE_BASE_CLASS} gap-2 rounded-full px-5 py-3 duration-150 ` +
  "whitespace-normal sm:whitespace-nowrap enabled:active:rounded-xl " +
  "disabled:text-[var(--color-flasher-disabled-text)]";

export const M3E_PILL_PRIMARY_CLASS =
  `${PILL_BASE_CLASS} ${PRIMARY_STATE_CLASS} disabled:bg-[var(--color-flasher-surface)]`;

export const M3E_PILL_TONAL_CLASS = `${PILL_BASE_CLASS} ${TONAL_STATE_CLASS}`;

export const M3E_PILL_DESTRUCTIVE_CLASS =
  `${PILL_BASE_CLASS} bg-red-700 font-semibold text-white enabled:hover:bg-red-600 ` +
  "enabled:active:bg-red-800 disabled:bg-[var(--color-flasher-surface)]";

const SEGMENT_BASE_CLASS =
  `${INTERACTIVE_BASE_CLASS} min-w-0 gap-1.5 px-3 py-2.5 leading-tight duration-200 ` +
  "wrap-anywhere select-none focus-visible:z-10";

const SEGMENT_SELECTED_CLASS =
  `rounded-full ${PRIMARY_STATE_CLASS} enabled:active:rounded-xl ` +
  "disabled:bg-[var(--color-flasher-selected-disabled-bg)] " +
  "disabled:text-[var(--color-flasher-selected-disabled-text)]";

const SEGMENT_UNSELECTED_CLASS =
  `${TONAL_STATE_CLASS} enabled:active:text-white enabled:active:rounded-[4px] ` +
  "disabled:text-[var(--color-flasher-disabled-text)]";

const GRID_2X2_TO_4_SHAPES: readonly string[] = [
  "rounded-ss-2xl rounded-se-[4px] rounded-es-[4px] rounded-ee-[4px] " +
    "sm:rounded-s-full sm:rounded-e-[8px]",
  "rounded-ss-[4px] rounded-se-2xl rounded-es-[4px] rounded-ee-[4px] sm:rounded-[8px]",
  "rounded-ss-[4px] rounded-se-[4px] rounded-es-2xl rounded-ee-[4px] sm:rounded-[8px]",
  "rounded-ss-[4px] rounded-se-[4px] rounded-es-[4px] rounded-ee-2xl " +
    "sm:rounded-s-[8px] sm:rounded-e-full",
];

function rowShapeClass(index: number, count: number): string {
  if (count <= 1) {
    return "rounded-full";
  }
  if (index <= 0) {
    return "rounded-s-full rounded-e-[8px]";
  }
  if (index >= count - 1) {
    return "rounded-s-[8px] rounded-e-full";
  }
  return "rounded-[8px]";
}

function grid2ShapeClass(index: number, count: number, isLastOdd: boolean): string {
  if (count <= 1) {
    return "rounded-full";
  }
  if (index < 0 || index >= count) {
    return "rounded-[4px]";
  }
  if (isLastOdd) {
    return "col-span-2 rounded-ss-[4px] rounded-se-[4px] rounded-es-2xl rounded-ee-2xl";
  }
  const row = Math.floor(index / 2);
  const lastRow = Math.floor((count - 1) / 2);
  const isStart = index % 2 === 0;
  const topStart = row === 0 && isStart ? "rounded-ss-2xl" : "rounded-ss-[4px]";
  const topEnd = row === 0 && !isStart ? "rounded-se-2xl" : "rounded-se-[4px]";
  const bottomStart = row === lastRow && isStart ? "rounded-es-2xl" : "rounded-es-[4px]";
  const bottomEnd = row === lastRow && !isStart ? "rounded-ee-2xl" : "rounded-ee-[4px]";
  return `${topStart} ${topEnd} ${bottomStart} ${bottomEnd}`;
}

export function m3eConnectedSegmentClass(options: M3eConnectedSegmentOptions): string {
  const { index, count, selected, responsiveGrid = "row" } = options;
  const isLastOdd = responsiveGrid === "grid-2" && count > 1 &&
    count % 2 === 1 && index === count - 1;
  if (selected) {
    const spanClass = isLastOdd ? " col-span-2" : "";
    return `${SEGMENT_BASE_CLASS} ${SEGMENT_SELECTED_CLASS}${spanClass}`;
  }
  const shape = responsiveGrid === "grid-2"
    ? grid2ShapeClass(index, count, isLastOdd)
    : responsiveGrid === "2x2-to-4" && count === 4 && index >= 0 && index < 4
      ? GRID_2X2_TO_4_SHAPES[index]
      : rowShapeClass(index, count);
  return `${SEGMENT_BASE_CLASS} ${SEGMENT_UNSELECTED_CLASS} ${shape}`;
}
