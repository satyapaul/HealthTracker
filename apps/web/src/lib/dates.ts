/** Lower bound for every date input; matches the API validator (year 1900..2100). */
export const MIN_DATE = '1900-01-01';

/** Today as YYYY-MM-DD (upper bound for operation / follow-up dates). */
export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}
