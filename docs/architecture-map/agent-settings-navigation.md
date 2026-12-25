# Architecture map: Agent settings navigation

Part of the architecture map: [docs/architecture-map.md](../architecture-map.md) says how to read it and lists every section's file.

## Agent settings navigation

- `web/app/sheet.js` — `v2SwitchAgent`, `v2Switchable`, `v2SwitchRefusal`, `v2SheetSay`, `v2RenderSheetBar`: the settings header switches between visible agents alphabetically, keeps the current tab when available, and confirms discarding unsaved edits. `v2Switchable` is the one rule for which agents the header's menu offers and which a switch may open (not deleted, archived or moved; the one shown is always listed, so an agent opened from the archive keeps its sheet). The chosen agent is checked before the question and again after its Yes (HB-2017); a sheet shut by then ends the switch. One no longer offered leaves the selection on the current agent with its edits kept, and `v2SheetSay` says why in `v2SheetNote` (`web/index.html`), a status line under the header, where a phone sees it (a toast is under the sheet). Within one opening, the header updates its identity, status and actions independently. Close and Back stay mounted, and a refreshed switcher keeps keyboard focus.
- `web/app/connections.js` — `drawPeers`: both the peer picker and granted-peer list sort alphabetically, regardless of running or sleeping state; state remains in each label.
- `scripts/ui/phone.js` — `phoneSettingsAgentSwitch`, `phonePeersPickApplyRemove`: phone navigation, cancelled unsaved-edit switches, old-sheet response isolation, alphabetical order and tap targets.

- `web/app/home.js` — `V2_VIEWS`, `v2AllSort`, `v2CurSort`, `renderV2`: All agents combines live agents across groups and ownership views without child indentation or manager pinning; defaults to A–Z and remembers its sort separately. Existing groups are unchanged.

