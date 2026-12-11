import { afterEach, expect, it, vi } from 'vitest';
import { envSettings } from '../src/config/envCatalog.js';
import { costBadgesOn } from '../src/orchestrator/usage/agentCosts.js';
import { newAgentBudget, newAgentStep } from '../src/orchestrator/usage/budgets.js';
import { modelReviewSetting } from '../src/orchestrator/usage/modelReview.js';
import { usageAlertRules } from '../src/orchestrator/usage/usageAlerts.js';

afterEach(() => vi.unstubAllEnvs());

it('uses positive finite spike thresholds from the supplied environment or the current install', () => {
  const defaults = { ratio: 3, minTokens: 20_000_000, newAgentTokens: 100_000_000 };
  vi.stubEnv('HATCHABOT_USAGE_ALERT_RATIO', ' 2.5 ');
  vi.stubEnv('HATCHABOT_USAGE_ALERT_MIN_TOKENS', '12');
  vi.stubEnv('HATCHABOT_USAGE_ALERT_NEW_TOKENS', '19');
  expect(usageAlertRules()).toEqual({ ratio: 2.5, minTokens: 12, newAgentTokens: 19 });
  expect(usageAlertRules({
    HATCHABOT_USAGE_ALERT_RATIO: '1.5', HATCHABOT_USAGE_ALERT_MIN_TOKENS: '27', HATCHABOT_USAGE_ALERT_NEW_TOKENS: '43',
  })).toEqual({ ratio: 1.5, minTokens: 27, newAgentTokens: 43 });
  expect(usageAlertRules({})).toEqual(defaults);
  for (const raw of ['', '0', '-1', 'Infinity', '12oops']) {
    expect(usageAlertRules({
      HATCHABOT_USAGE_ALERT_RATIO: raw, HATCHABOT_USAGE_ALERT_MIN_TOKENS: raw, HATCHABOT_USAGE_ALERT_NEW_TOKENS: raw,
    })).toEqual(defaults);
  }
});

it('uses catalogue defaults for missing settings and keeps each parser’s malformed-value rule', () => {
  const replacements = [
    [envSettings.usageAlertRatio, '4'], [envSettings.usageAlertMinTokens, '71'], [envSettings.usageAlertNewTokens, '83'],
    [envSettings.newAgentBudget, '12 pause'], [envSettings.newAgentAlertEvery, '8'],
    [envSettings.modelReview, 'off'], [envSettings.costBadges, 'off'],
  ] as const;
  const originals = replacements.map(([entry]) => [entry, entry.default] as const);
  try {
    for (const [entry, value] of replacements) {
      entry.default = value;
      vi.stubEnv(entry.name, undefined);
    }
    const thresholds = { ratio: 4, minTokens: 71, newAgentTokens: 83 };
    expect(usageAlertRules()).toEqual(thresholds);
    expect(newAgentBudget()).toEqual({ usd: 12, atLimit: 'pause' });
    expect(newAgentStep()).toBe(8);
    expect(modelReviewSetting()).toBe('off');
    expect(costBadgesOn()).toBe(false);

    for (const [entry] of replacements) vi.stubEnv(entry.name, 'malformed');
    expect(usageAlertRules()).toEqual(thresholds);
    expect(newAgentBudget()).toBeUndefined();
    expect(newAgentStep()).toBeUndefined();
    expect(modelReviewSetting()).toBe('weekly');
    expect(costBadgesOn()).toBe(true);
  } finally {
    for (const [entry, value] of originals) entry.default = value;
  }
});

it('reads the default budget and alert step for each new agent', () => {
  vi.stubEnv('HATCHABOT_NEW_AGENT_BUDGET', ' $25.50 PAUSE ');
  vi.stubEnv('HATCHABOT_NEW_AGENT_ALERT_EVERY', ' $3.75 ');
  expect(newAgentBudget()).toEqual({ usd: 25.5, atLimit: 'pause' });
  expect(newAgentStep()).toBe(3.75);
  expect(newAgentBudget({ HATCHABOT_NEW_AGENT_BUDGET: '50' })).toEqual({ usd: 50, atLimit: 'warn' });
  expect(newAgentStep({ HATCHABOT_NEW_AGENT_ALERT_EVERY: '1' })).toBe(1);
  const withAction = { HATCHABOT_NEW_AGENT_BUDGET: '25 pause', HATCHABOT_NEW_AGENT_ALERT_EVERY: '25 pause' };
  expect(newAgentBudget(withAction)).toEqual({ usd: 25, atLimit: 'pause' });
  expect(newAgentStep(withAction)).toBeUndefined();
  for (const raw of [undefined, '', 'off', '0.99', '100001', '3.123']) {
    expect(newAgentBudget({ HATCHABOT_NEW_AGENT_BUDGET: raw })).toBeUndefined();
    expect(newAgentStep({ HATCHABOT_NEW_AGENT_ALERT_EVERY: raw })).toBeUndefined();
  }
});

it('keeps the distinct off values for the weekly review and cost badges', () => {
  for (const raw of [undefined, '', 'other', ' OFF ', '0', 'False', 'no', 'Never']) {
    vi.stubEnv('HATCHABOT_MODEL_REVIEW', raw);
    vi.stubEnv('HATCHABOT_COST_BADGES', raw);
    const off = [' OFF ', '0', 'False', 'no'].includes(raw ?? '');
    expect(modelReviewSetting()).toBe(off || raw === 'Never' ? 'off' : 'weekly');
    expect(costBadgesOn()).toBe(!off);
  }
  expect(modelReviewSetting('')).toBe('weekly');
});

it.each([
  ['off', 'weekly', false, 'weekly'],
  ['on', 'off', true, 'off'],
] as const)('controls cost badges (%s) independently of model review (%s)', (badges, review, badgesOn, cadence) => {
  vi.stubEnv('HATCHABOT_COST_BADGES', badges);
  vi.stubEnv('HATCHABOT_MODEL_REVIEW', review);
  expect(costBadgesOn()).toBe(badgesOn);
  expect(modelReviewSetting()).toBe(cadence);
});
