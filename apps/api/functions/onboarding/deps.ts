/**
 * Dependency bundle for the onboarding domain. Core logic takes these as
 * parameters so unit tests inject fakes; the Lambda entry builds them from env.
 */
import type { DbPort } from './ports/db';
import type { CounterPort } from './ports/limiter';
import type { Logger } from './logger';

export interface OnboardingConfig {
  /** Max re-applications per user per window (default 5). */
  reapplyMaxPerWindow: number;
  /** Re-apply window in seconds (default 24h). */
  reapplyWindowSeconds: number;
}

export interface OnboardingDeps {
  db: DbPort;
  counter: CounterPort;
  logger: Logger;
  config: OnboardingConfig;
}
