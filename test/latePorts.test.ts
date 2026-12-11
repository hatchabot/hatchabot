import { describe, expect, it } from 'vitest';
import { latePorts } from '../src/api/latePorts.js';

/** The named ports registerRoutes reaches its later services through (HB-1619, src/api/latePorts.ts). */
describe('latePorts', () => {
  interface Ports { garden: { water(): string }; shed: () => number }

  it('answers a port once it is filled, and says which one was read too soon', () => {
    const late = latePorts<Ports>({ garden: true, shed: true });
    expect(() => late.ports.garden.water()).toThrow(/garden is used before registerRoutes has built it/);
    const garden = late.fill('garden', { water: () => 'watered' });
    expect(garden.water()).toBe('watered');
    expect(late.ports.garden.water()).toBe('watered');
    expect(late.unfilled()).toEqual(['shed']);
    expect(() => late.assertFilled()).toThrow('registerRoutes left named ports unfilled: shed');
    late.fill('shed', () => 3);
    expect(late.ports.shed()).toBe(3);
    expect(late.unfilled()).toEqual([]);
    late.assertFilled();
  });

  it('refuses a port filled twice, or one it was not told of', () => {
    const late = latePorts<Ports>({ garden: true, shed: true });
    late.fill('shed', () => 1);
    expect(() => late.fill('shed', () => 2)).toThrow(/shed was filled twice/);
    expect(late.ports.shed()).toBe(1);
    expect(() => (late.fill as (n: string, v: unknown) => unknown)('pond', {})).toThrow(/pond is not a named port/);
  });
});
