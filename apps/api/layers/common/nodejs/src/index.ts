/**
 * Public API for the shared common Lambda layer (`@postopcare/common`).
 */
export type { UserRole, RlsContext, QueryRunner, RlsContextErrorCode } from './rls';
export {
  RlsContextError,
  normalizeAuthorizerContext,
  normalizeAuthContextAllowingUnlinkedPatient,
  applyRlsContext,
  withRlsContext,
} from './rls';
export type { Pool, PoolClient } from './pg';
export {
  createPool,
  asQueryRunner,
  withTransaction,
  setRlsContext,
  withRlsTransaction,
  assertNotPrivileged,
  assertAccountActive,
  getAccountStatus,
  AccountStatusError,
} from './pg';
export type { DbConstraintKind } from './pg-errors';
export {
  DbConstraintError,
  DbPermissionError,
  classifyPgError,
  classifyPgPermissionError,
} from './pg-errors';
export type { DateCheckFailure, IsoDateOptions } from './date-validation';
export {
  MIN_DATE_YEAR,
  MAX_DATE_YEAR,
  MAX_AGE_YEARS,
  checkIsoDate,
  dateCheckMessage,
  isValidAgeYears,
} from './date-validation';
