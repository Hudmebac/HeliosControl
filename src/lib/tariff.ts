/**
 * Tariff maths, kept free of React and browser APIs so it can be tested.
 *
 * A tariff is a list of periods that between them cover the day, each with a
 * pence-per-kWh rate, plus a standing charge and an export rate. Cost is worked
 * out from metered kWh, never from a guess.
 */

export interface TariffPeriod {
  id: string;
  label: string;
  /** HH:MM, 24-hour. */
  start: string;
  /** HH:MM, 24-hour, exclusive. Earlier than start means the period runs over midnight. */
  end: string;
  /** Pence per kWh. */
  ratePence: number;
}

export interface TariffSettings {
  periods: TariffPeriod[];
  /** Pence per day, regardless of usage. */
  standingChargePence: number;
  /** Pence per kWh exported to the grid. */
  exportRatePence: number;
}

export type ImportKwhByPeriod = Record<string, number>;

export interface CostSummary {
  importPence: number;
  exportCreditPence: number;
  standingPence: number;
  totalPence: number;
  byPeriod: { period: TariffPeriod; kwh: number; pence: number }[];
  importKwh: number;
  exportKwh: number;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Minutes from midnight, or null when the text is not HH:MM. */
export function minutesOf(hhmm: string): number | null {
  const match = HHMM.exec(hhmm.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function isWholeDay(period: TariffPeriod): boolean {
  const start = minutesOf(period.start);
  const end = minutesOf(period.end);
  return start !== null && end !== null && start === end;
}

/** The period containing a moment in the day, or null when none covers it. */
export function periodAt(
  periods: TariffPeriod[],
  at: Date
): TariffPeriod | null {
  const minutes = at.getHours() * 60 + at.getMinutes();
  for (const period of periods) {
    const start = minutesOf(period.start);
    const end = minutesOf(period.end);
    if (start === null || end === null) continue;
    if (start === end) return period; // a whole-day band
    const inside =
      start < end
        ? minutes >= start && minutes < end
        : minutes >= start || minutes < end; // wraps midnight
    if (inside) return period;
  }
  return null;
}

/**
 * Everything wrong with a set of periods, in plain sentences.
 *
 * Gaps are reported because an unmetered minute would silently cost nothing.
 */
export function validatePeriods(periods: TariffPeriod[]): string[] {
  const problems: string[] = [];
  if (periods.length === 0) {
    problems.push("Add at least one rate period.");
    return problems;
  }

  const spans: { period: TariffPeriod; start: number; end: number }[] = [];
  for (const period of periods) {
    const start = minutesOf(period.start);
    const end = minutesOf(period.end);
    if (start === null || end === null) {
      problems.push(`"${period.label || "Unnamed"}" needs valid HH:MM times.`);
      continue;
    }
    if (!Number.isFinite(period.ratePence) || period.ratePence < 0) {
      problems.push(`"${period.label || "Unnamed"}" needs a rate of 0p or more.`);
    }
    if (start === end) {
      // A whole-day band only makes sense on its own.
      if (periods.length > 1) {
        problems.push(`"${period.label || "Unnamed"}" covers the whole day, so remove the other periods.`);
      }
      continue;
    }
    if (start < end) spans.push({ period, start, end });
    else {
      spans.push({ period, start, end: 1440 });
      // A period ending at midnight has no small-hours half at all - adding an
      // empty span would look like a phantom overlap.
      if (end > 0) spans.push({ period, start: 0, end });
    }
  }

  spans.sort((a, b) => a.start - b.start);
  for (let index = 1; index < spans.length; index += 1) {
    const previous = spans[index - 1];
    const current = spans[index];
    if (current.start < previous.end) {
      problems.push(
        `"${previous.period.label}" and "${current.period.label}" overlap.`
      );
    } else if (current.start > previous.end) {
      problems.push(
        `No rate covers ${toHhMm(previous.end)} to ${toHhMm(current.start)}.`
      );
    }
  }
  if (spans.length > 0 && spans[0].start > 0) {
    problems.push(`No rate covers 00:00 to ${toHhMm(spans[0].start)}.`);
  }
  if (spans.length > 0 && spans[spans.length - 1].end < 1440) {
    problems.push(`No rate covers ${toHhMm(spans[spans.length - 1].end)} to 00:00.`);
  }

  return [...new Set(problems)];
}

export function toHhMm(minutes: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.round(minutes)));
  const hours = Math.floor(clamped / 60) % 24;
  const mins = clamped % 60;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

export function summariseCost(
  settings: TariffSettings,
  importKwhByPeriod: ImportKwhByPeriod,
  exportKwh: number,
  days = 1
): CostSummary {
  const byPeriod = settings.periods.map((period) => {
    const kwh = importKwhByPeriod[period.id] ?? 0;
    return { period, kwh, pence: kwh * period.ratePence };
  });

  const importKwh = byPeriod.reduce((total, row) => total + row.kwh, 0);
  const importPence = byPeriod.reduce((total, row) => total + row.pence, 0);
  const exportCreditPence = exportKwh * settings.exportRatePence;
  const standingPence = settings.standingChargePence * Math.max(1, days);

  return {
    importPence,
    exportCreditPence,
    standingPence,
    totalPence: importPence + standingPence - exportCreditPence,
    byPeriod,
    importKwh,
    exportKwh,
  };
}

export function formatMoney(pence: number): string {
  const sign = pence < 0 ? "-" : "";
  const value = Math.abs(pence) / 100;
  return `${sign}£${value.toFixed(2)}`;
}

/** A sensible starting tariff: one flat rate, changed in Settings → Costs. */
export function defaultTariff(): TariffSettings {
  return {
    periods: [
      {
        id: "standard",
        label: "Standard",
        start: "00:00",
        end: "00:00",
        ratePence: 24.5,
      },
    ],
    standingChargePence: 60,
    exportRatePence: 15,
  };
}
