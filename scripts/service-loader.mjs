// Resolve the pinned tsx entry inside this install, including paths with # or ?.
// A bare package import could load another installation's copy after a partial upgrade.
await import(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url));
