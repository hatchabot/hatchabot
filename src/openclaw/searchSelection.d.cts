export function searchSelection(policy: { own: string[]; fleetOn: boolean; fleetKey?: string }, current: string | undefined,
  keys: string[], heldHash: string): { mode: 'custom' | 'auto' | 'duckduckgo'; rebuild?: boolean };
