// The Sending pace from Settings — minutes between messages and the batch
// pause — shared by the dashboard (Settings, the composer, finish estimates)
// and the background, which reads it live before scheduling every send.
//
// Stored in the CRM store (not localStorage) because unlike a pane width this
// genuinely should follow you between machines — Facebook rate-limits the
// account, not the browser.

import type { Store } from './storage';
import { DEFAULTS, type Campaign, type CampaignConfig } from './campaigns';

/** Pace in the units the UI uses: minutes, and a message count. */
export interface SendingPace {
  minDelay: number;
  maxDelay: number;
  batchSize: number;
  pauseMin: number;
  pauseMax: number;
}

export const SENDING_PACE_KEY = 'sendingPace';

export const DEFAULT_PACE: SendingPace = {
  minDelay: DEFAULTS.minDelayMs / 60000,
  maxDelay: DEFAULTS.maxDelayMs / 60000,
  batchSize: DEFAULTS.batchSize,
  pauseMin: DEFAULTS.pauseMinMs / 60000,
  pauseMax: DEFAULTS.pauseMaxMs / 60000,
};

/** The saved pace, falling back per-field so a partial or older value from
 *  another machine can't produce a NaN in a number input. */
export function readPace(store: Pick<Store, 'settings'>): SendingPace {
  const raw = (store.settings as Record<string, unknown>)?.[SENDING_PACE_KEY] as Partial<SendingPace> | undefined;
  const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  return {
    minDelay: num(raw?.minDelay, DEFAULT_PACE.minDelay),
    maxDelay: num(raw?.maxDelay, DEFAULT_PACE.maxDelay),
    batchSize: num(raw?.batchSize, DEFAULT_PACE.batchSize),
    pauseMin: num(raw?.pauseMin, DEFAULT_PACE.pauseMin),
    pauseMax: num(raw?.pauseMax, DEFAULT_PACE.pauseMax),
  };
}

/** A Settings/composer pace (minutes) as the campaign config the sender uses (ms). */
export function paceToConfig(p: SendingPace): CampaignConfig {
  return {
    minDelayMs: Math.round(p.minDelay * 60000),
    maxDelayMs: Math.round(p.maxDelay * 60000),
    batchSize: Math.round(p.batchSize),
    batchJitter: DEFAULTS.batchJitter,
    pauseMinMs: Math.round(p.pauseMin * 60000),
    pauseMaxMs: Math.round(p.pauseMax * 60000),
  };
}

/**
 * The pace a campaign actually sends at: the live Settings pace, unless the
 * campaign was started with a pace overridden in the composer, which it keeps.
 * `settings` undefined (couldn't be read) falls back to the stored config.
 */
export function effectivePace(c: Pick<Campaign, 'config' | 'paceOverride'>, settings: CampaignConfig | undefined): CampaignConfig {
  return c.paceOverride || !settings ? c.config : settings;
}
