import { describe, expect, it } from 'vitest';
import { classifyPgError, DbConstraintError } from './pg-errors';

describe('classifyPgError', () => {
  it.each([
    ['23505', 'unique'],
    ['23503', 'foreign_key'],
    ['23514', 'check'],
    ['22P02', 'invalid_input'],
    ['22008', 'invalid_input'],
    ['22007', 'invalid_input'],
    ['22003', 'invalid_input'],
    ['22001', 'invalid_input'],
  ])('maps %s to %s', (code, kind) => {
    const e = classifyPgError({ code, constraint: 'some_constraint' });
    expect(e).toBeInstanceOf(DbConstraintError);
    expect(e?.kind).toBe(kind);
    expect(e?.constraint).toBe('some_constraint');
  });

  it('never carries the pg detail (row values) in the message', () => {
    const e = classifyPgError({
      code: '23505',
      constraint: 'patients_max_id_key',
      detail: 'Key (max_id)=(SECRET-123) already exists.',
      message: 'duplicate key value violates unique constraint',
    });
    expect(e?.message).not.toContain('SECRET');
    expect(JSON.stringify(e)).not.toContain('SECRET');
  });

  it('returns null for non-client errors and non-objects', () => {
    expect(classifyPgError({ code: '57P01' })).toBeNull();
    expect(classifyPgError({ code: '42601' })).toBeNull();
    expect(classifyPgError(new Error('boom'))).toBeNull();
    expect(classifyPgError(null)).toBeNull();
    expect(classifyPgError('23505')).toBeNull();
  });

  it('handles a missing constraint name', () => {
    expect(classifyPgError({ code: '23505' })?.constraint).toBeNull();
  });
});
