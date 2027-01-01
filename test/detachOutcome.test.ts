import { describe, expect, it } from 'vitest';
import { spareDetachOutcome } from '../src/domain/detachOutcome.js';

describe('what a Slack or Discord detach says about the spare', () => {
  it('says it was saved, says it could not be, and says nothing when the server does not', () => {
    expect(spareDetachOutcome({ parked: true })).toBe('It was saved as a spare.');
    expect(spareDetachOutcome({ parked: false })).toBe('It could not be saved as a spare.');
    for (const older of [{}, null, undefined]) expect(spareDetachOutcome(older)).toBe('');
  });
});
