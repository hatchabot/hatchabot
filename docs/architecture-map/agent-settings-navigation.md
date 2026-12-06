# Architecture map: Agent settings navigation

Part of the architecture map: [docs/architecture-map.md](../architecture-map.md) says how to read it and lists every section's file.

## Agent settings navigation

- `web/app/sheet.js` — `v2SwitchAgent`, `v2RenderSheetBar`: the settings header switches between visible agents alphabetically, keeps the current tab when available, and confirms discarding unsaved edits. While the switcher has the keyboard a poll draws the bar again only when something in it changed (`v2BarDrawn`), and puts the keyboard back.
- `web/app/connections.js` — `drawPeers`: both the peer picker and granted-peer list sort alphabetically, regardless of running or sleeping state; state remains in each label.
- `scripts/ui/phone.js` — `phoneSettingsAgentSwitch`, `phonePeersPickApplyRemove`: phone navigation, cancelled unsaved-edit switches, old-sheet response isolation, alphabetical order and tap targets.

- `web/app/home.js` — `V2_VIEWS`, `v2AllSort`, `v2CurSort`, `renderV2`: All agents combines live agents across groups and ownership views without child indentation or manager pinning; defaults to A–Z and remembers its sort separately. Existing groups are unchanged.

