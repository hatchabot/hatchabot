// A candidate needs a concrete release. An existing image can carry a channel
// label, in which case the seed keeps its legacy memory layout.
// olderPeer compares the installed label to stable 2026.8.0, including prereleases.
export const releaseLabels = [
  { label: '2026.7.99', release: '2026.7.99', engine: 'baked', olderThanMemoryPort: true, olderPeer: true, memory: 'agents.defaults.memorySearch' },
  { label: 'v2026.7.1-2', release: '2026.7.1-2', engine: 'baked', olderThanMemoryPort: true, olderPeer: true, memory: 'agents.defaults.memorySearch' },
  { label: '2026.8.0', release: '2026.8.0', engine: 'none', olderThanMemoryPort: false, olderPeer: false, memory: 'memory.search' },
  { label: '2026.8.0-1', release: '2026.8.0-1', engine: 'none', olderThanMemoryPort: false, olderPeer: false, memory: 'memory.search' },
  { label: '2026.9.8-rc.2', release: '2026.9.8-rc.2', engine: 'none', olderThanMemoryPort: false, olderPeer: false, memory: 'memory.search' },
  { label: 'v2026.9.8', release: '2026.9.8', engine: 'none', olderThanMemoryPort: false, olderPeer: false, memory: 'memory.search' },
  { label: '2026.8.0-rc..1', release: undefined, engine: undefined, olderThanMemoryPort: false, olderPeer: true, memory: 'memory.search' },
  { label: '2026.8.0-.rc', release: undefined, engine: undefined, olderThanMemoryPort: false, olderPeer: true, memory: 'memory.search' },
  { label: '2026.8.0-rc.', release: undefined, engine: undefined, olderThanMemoryPort: false, olderPeer: true, memory: 'memory.search' },
  { label: ' \t ', useDefault: true, release: undefined, engine: undefined, olderThanMemoryPort: false, olderPeer: false, memory: 'agents.defaults.memorySearch' },
  { label: 'nightly', release: undefined, engine: undefined, olderThanMemoryPort: false, olderPeer: false, memory: 'agents.defaults.memorySearch' },
  { label: '2026.8', release: undefined, engine: undefined, olderThanMemoryPort: false, olderPeer: false, memory: 'memory.search' },
  { label: '2026.8.0extra', release: undefined, engine: undefined, olderThanMemoryPort: false, olderPeer: false, memory: 'memory.search' },
] as const;

/** A blank build request selects the Dockerfile. An installed blank label still has its own row above. */
export function expectedBuild(row: typeof releaseLabels[number], dockerfileRelease: string, defaultEngine: 'baked' | 'none') {
  return 'useDefault' in row ? { release: dockerfileRelease, engine: defaultEngine } : row;
}
