/**
 * Shared calendar-date and age validators for API boundaries.
 *
 * Pure functions that return a PHI-free failure reason (or null when valid) so
 * each domain wraps the result in its own typed AppError with the field name.
 */
export const MIN_DATE_YEAR = 1900;
export const MAX_DATE_YEAR = 2100;
export const MAX_AGE_YEARS = 120;

export type DateCheckFailure = 'format' | 'range' | 'future';

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface IsoDateOptions {
  /** Reject dates after today. Evaluated with `now` and a +14h tolerance (UTC+14 is the latest zone). */
  noFuture?: boolean;
  /** Clock for the no-future check; defaults to the current time. */
  now?: Date;
}

/**
 * Check an ISO `YYYY-MM-DD` string: real calendar date, year within
 * 1900..2100, and (optionally) not in the future. Returns null when valid.
 */
export function checkIsoDate(value: unknown, opts: IsoDateOptions = {}): DateCheckFailure | null {
  if (typeof value !== 'string') return 'format';
  const m = ISO_DATE.exec(value);
  if (!m) return 'format';
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < MIN_DATE_YEAR || year > MAX_DATE_YEAR) return 'range';
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return 'format';
  }
  if (opts.noFuture) {
    const limit = new Date((opts.now ?? new Date()).getTime() + 14 * 3_600_000)
      .toISOString()
      .slice(0, 10);
    if (value > limit) return 'future';
  }
  return null;
}

/** Human-readable (PHI-free) message for a failed date check. */
export function dateCheckMessage(field: string, failure: DateCheckFailure): string {
  switch (failure) {
    case 'format':
      return `Field '${field}' must be a valid ISO date (YYYY-MM-DD)`;
    case 'range':
      return `Field '${field}' must be between ${MIN_DATE_YEAR} and ${MAX_DATE_YEAR}`;
    case 'future':
      return `Field '${field}' cannot be in the future`;
  }
}

/**
 * True when `value` is a number from 0 to 120 with at most one decimal place
 * (patients.age_years is NUMERIC(4,1); paediatric patients have ages like 4.5).
 */
export function isValidAgeYears(value: unknown): boolean {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_AGE_YEARS &&
    Math.round(value * 10) / 10 === value
  );
}
