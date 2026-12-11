import { readSetting } from '../config/liveSettings.js';
/**
 * How long an idle agent runs before it is put to sleep: read by the sleep
 * sweep and a start, and by the machine settings that show and set the
 * default (HB-1620: it was in lifecycle/hibernate.ts).
 */

/** HATCHABOT_HIBERNATE_AFTER as milliseconds: 90m, 6h, 2d; 0 or unset = off. */
export function hibernateAfterMs(raw = readSetting('HATCHABOT_HIBERNATE_AFTER')): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(m|min|h|hr|d)?\s*$/i.exec(raw ?? '');
  if (!m) return 0;
  const n = Number(m[1]);
  const unit = (m[2] ?? 'h').toLowerCase();
  const mult = unit.startsWith('m') ? 60_000 : unit.startsWith('d') ? 86_400_000 : 3_600_000;
  return Math.max(0, Math.round(n * mult));
}
