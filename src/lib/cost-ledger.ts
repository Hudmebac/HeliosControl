/**
 * Turns successive inverter readings into kWh per tariff period.
 *
 * The inverter reports running totals for the day (grid import and export in
 * kWh). Cost comes from the difference between readings, attributed to the
 * period the reading was taken in. That way a reading that arrives while the
 * cloud is down counts exactly like any other.
 *
 * Kept free of browser APIs so it can be tested.
 */

import { periodAt, type TariffSettings } from "./tariff";

export interface ReadingSample {
  at: number;
  gridImportKwh?: number;
  gridExportKwh?: number;
}

export interface CostLedger {
  /** YYYY-MM-DD, local date the totals belong to. */
  date: string;
  importKwhByPeriod: Record<string, number>;
  exportKwh: number;
  startedAt: number | null;
  lastAt: number | null;
  /** Previous readings, used to work out the difference. */
  last: { at: number; gridImportKwh: number; gridExportKwh: number } | null;
}

export function localDateKey(at: Date): string {
  const year = at.getFullYear();
  const month = String(at.getMonth() + 1).padStart(2, "0");
  const day = String(at.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function emptyLedger(date: string): CostLedger {
  return {
    date,
    importKwhByPeriod: {},
    exportKwh: 0,
    startedAt: null,
    lastAt: null,
    last: null,
  };
}

/**
 * Fold one reading into the ledger.
 *
 * A total that went down means the inverter's day rolled over (or was reset),
 * so that reading is taken as the new starting point rather than a negative
 * amount of energy.
 */
export function applyReading(
  ledger: CostLedger,
  sample: ReadingSample,
  tariff: TariffSettings
): CostLedger {
  const at = new Date(sample.at);
  const date = localDateKey(at);
  const base = ledger.date === date ? ledger : emptyLedger(date);

  const importKwh = Number.isFinite(sample.gridImportKwh)
    ? (sample.gridImportKwh as number)
    : base.last?.gridImportKwh ?? 0;
  const exportKwh = Number.isFinite(sample.gridExportKwh)
    ? (sample.gridExportKwh as number)
    : base.last?.gridExportKwh ?? 0;

  if (!base.last) {
    return {
      ...base,
      startedAt: sample.at,
      lastAt: sample.at,
      last: { at: sample.at, gridImportKwh: importKwh, gridExportKwh: exportKwh },
    };
  }

  const importDelta = Math.max(0, importKwh - base.last.gridImportKwh);
  const exportDelta = Math.max(0, exportKwh - base.last.gridExportKwh);

  const period = periodAt(tariff.periods, at);
  const nextByPeriod = { ...base.importKwhByPeriod };
  if (period && importDelta > 0) {
    nextByPeriod[period.id] = (nextByPeriod[period.id] ?? 0) + importDelta;
  }

  return {
    ...base,
    importKwhByPeriod: nextByPeriod,
    exportKwh: base.exportKwh + exportDelta,
    lastAt: sample.at,
    last: { at: sample.at, gridImportKwh: importKwh, gridExportKwh: exportKwh },
  };
}
