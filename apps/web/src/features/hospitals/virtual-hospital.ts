import type { OnboardingHospital } from '../../api/types';

/** System-seeded Virtual Hospital (db V8): no physical facility, remote consultation. */
export const VIRTUAL_HOSPITAL_ID = '00000000-0000-0000-0000-000000000000';
export const VIRTUAL_HOSPITAL_LABEL = 'Virtual / Remote Consultation (no physical hospital)';

export function isVirtualHospital(id: string | null | undefined): boolean {
  return id === VIRTUAL_HOSPITAL_ID;
}

/** Pin the Virtual Hospital first and give it the plain-language label. */
export function pinVirtualHospital(hospitals: OnboardingHospital[]): OnboardingHospital[] {
  const virtual = hospitals.find((h) => isVirtualHospital(h.id));
  const rest = hospitals.filter((h) => !isVirtualHospital(h.id));
  return virtual ? [{ ...virtual, hospitalName: VIRTUAL_HOSPITAL_LABEL }, ...rest] : rest;
}
