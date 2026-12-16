export const legacyRequests: readonly string[];
export function checkReadShape(path: string, body: unknown): string | undefined;
export function installRecorder(window: { fetch: typeof fetch }, exceptions: readonly string[], readShape: typeof checkReadShape): void;
