import type { AgentHealth, CapabilitySettings } from '../domain/types.js';

export declare const maxResultBytes: number;
export declare const maxAddedTools: number;
export function normalizeHealth(report: unknown): AgentHealth;
export function activeConfig(snapshot: unknown): unknown;
export function observe(settings: CapabilitySettings, health: unknown, config: unknown, inventory: unknown,
  keys: string[], paths: object): Record<string, unknown>;
export function toolPaths(wanted: string[], home?: string, agentPath?: string): Record<string, unknown>;
