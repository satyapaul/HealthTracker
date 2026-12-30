/**
 * Classification of raw PostgreSQL errors into a small, PHI-safe error type.
 *
 * Why: node-postgres errors carry a `detail` string that embeds the offending
 * row's VALUES (e.g. `Key (max_id)=(...) already exists`). Letting those reach
 * logs or error envelopes would leak PHI. {@link DbConstraintError} keeps only
 * the failure `kind` and the constraint name; its message is a fixed string.
 *
 * Adapters throw it; services catch it OUTSIDE the transaction callback (after
 * the rollback) and map it to a 4xx AppError.
 */
export type DbConstraintKind = 'unique' | 'foreign_key' | 'check' | 'invalid_input';

export class DbConstraintError extends Error {
  readonly kind: DbConstraintKind;
  readonly constraint: string | null;
  constructor(kind: DbConstraintKind, constraint: string | null) {
    super(`Database constraint violation (${kind})`);
    this.name = 'DbConstraintError';
    this.kind = kind;
    this.constraint = constraint;
  }
}

const INVALID_INPUT_CODES = new Set([
  '22P02', // invalid_text_representation (e.g. non-uuid text for a uuid column)
  '22008', // datetime_field_overflow (e.g. 2026-02-31)
  '22007', // invalid_datetime_format
  '22003', // numeric_value_out_of_range
  '22001', // string_data_right_truncation
  '22023', // invalid_parameter_value (raised by the V32 definer functions)
]);

/**
 * Map a thrown pg error to a {@link DbConstraintError}, or null when it is not
 * a client-attributable data error (connection loss, syntax error, ... stay 5xx).
 */
export function classifyPgError(err: unknown): DbConstraintError | null {
  if (typeof err !== 'object' || err === null) return null;
  const { code, constraint } = err as { code?: unknown; constraint?: unknown };
  if (typeof code !== 'string') return null;
  const name = typeof constraint === 'string' ? constraint : null;
  if (code === '23505') return new DbConstraintError('unique', name);
  if (code === '23503') return new DbConstraintError('foreign_key', name);
  if (code === '23514') return new DbConstraintError('check', name);
  if (INVALID_INPUT_CODES.has(code)) return new DbConstraintError('invalid_input', name);
  return null;
}

/**
 * A permission failure raised by the database (SQLSTATE 42501: a guard trigger
 * such as V18 `patients_admin_only_columns`, or an RLS WITH CHECK rejection).
 * Message is fixed; only the constraint name is kept (no values, no PHI).
 */
export class DbPermissionError extends Error {
  readonly constraint: string | null;
  constructor(constraint: string | null) {
    super('Database permission denied');
    this.name = 'DbPermissionError';
    this.constraint = constraint;
  }
}

/** Map a thrown pg error to a {@link DbPermissionError} (42501), else null. */
export function classifyPgPermissionError(err: unknown): DbPermissionError | null {
  if (typeof err !== 'object' || err === null) return null;
  const { code, constraint } = err as { code?: unknown; constraint?: unknown };
  if (code !== '42501') return null;
  return new DbPermissionError(typeof constraint === 'string' ? constraint : null);
}
