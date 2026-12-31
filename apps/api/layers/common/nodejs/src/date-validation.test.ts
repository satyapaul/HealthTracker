import { describe, it, expect } from 'vitest';
import { checkIsoDate, dateCheckMessage, isValidAgeYears } from './date-validation';

const NOW = new Date('2026-03-10T10:00:00.000Z');

describe('checkIsoDate', () => {
  it('accepts a valid date', () => {
    expect(checkIsoDate('2025-12-31')).toBeNull();
    expect(checkIsoDate('2024-02-29')).toBeNull();
  });
  it('rejects non-calendar and malformed values', () => {
    expect(checkIsoDate('2025-02-30')).toBe('format');
    expect(checkIsoDate('2023-02-29')).toBe('format');
    expect(checkIsoDate('2025-13-01')).toBe('format');
    expect(checkIsoDate('25-01-01')).toBe('format');
    expect(checkIsoDate(20250101)).toBe('format');
  });
  it('rejects years outside 1900..2100 (year 40210 is not a 4-digit year)', () => {
    expect(checkIsoDate('40210-02-20')).toBe('format');
    expect(checkIsoDate('1899-12-31')).toBe('range');
    expect(checkIsoDate('2101-01-01')).toBe('range');
    expect(checkIsoDate('0000-01-01')).toBe('range');
  });
  it('rejects future dates only when noFuture is set', () => {
    expect(checkIsoDate('2030-01-01', { now: NOW })).toBeNull();
    expect(checkIsoDate('2030-01-01', { noFuture: true, now: NOW })).toBe('future');
    expect(checkIsoDate('2026-03-10', { noFuture: true, now: NOW })).toBeNull();
    expect(checkIsoDate('2026-03-11', { noFuture: true, now: NOW })).toBeNull();
    expect(checkIsoDate('2026-03-12', { noFuture: true, now: NOW })).toBe('future');
  });
  it('builds a PHI-free message naming the field', () => {
    expect(dateCheckMessage('dateOfOperation', 'future')).toContain('dateOfOperation');
  });
});

describe('isValidAgeYears', () => {
  it('accepts 0..120 with at most one decimal', () => {
    expect(isValidAgeYears(0)).toBe(true);
    expect(isValidAgeYears(120)).toBe(true);
    expect(isValidAgeYears(121)).toBe(false);
    expect(isValidAgeYears(-1)).toBe(false);
    expect(isValidAgeYears(4.5)).toBe(true);
    expect(isValidAgeYears(4.55)).toBe(false);
    expect(isValidAgeYears(Number.NaN)).toBe(false);
    expect(isValidAgeYears('40')).toBe(false);
  });
});
