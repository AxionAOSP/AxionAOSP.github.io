// SPDX-License-Identifier: Apache-2.0

const BYTES_PER_KIB = 1024;
const HIGH_PRECISION_UNIT = 3;
const HIGH_PRECISION_DECIMALS = 2;
const DEFAULT_DECIMALS = 1;
const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

function unitDecimals(unitIndex: number): number {
  if (unitIndex === 0) {
    return 0;
  }
  return unitIndex >= HIGH_PRECISION_UNIT ? HIGH_PRECISION_DECIMALS : DEFAULT_DECIMALS;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  let value = bytes;
  let unitIndex = 0;
  while (value >= BYTES_PER_KIB && unitIndex < BYTE_UNITS.length - 1) {
    value /= BYTES_PER_KIB;
    unitIndex += 1;
  }
  const decimals = unitDecimals(unitIndex);
  const formatted = value.toFixed(decimals);
  if (unitIndex < BYTE_UNITS.length - 1 && Number(formatted) >= BYTES_PER_KIB) {
    const nextUnitIndex = unitIndex + 1;
    const promoted = (value / BYTES_PER_KIB).toFixed(unitDecimals(nextUnitIndex));
    return `${promoted} ${BYTE_UNITS[nextUnitIndex]}`;
  }
  return `${formatted} ${BYTE_UNITS[unitIndex]}`;
}
