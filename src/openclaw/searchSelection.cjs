// Both the watcher and the passive read run this decision inside the agent.
// 'auto' means OpenClaw chooses from credentials actually in the container.
function searchSelection(policy, current, keys, heldHash) {
  if (current && current !== 'duckduckgo') return { mode: 'custom' };
  const length = policy.fleetKey?.length;
  const fleet = (length === 64 || length === 16) && heldHash.slice(0, length) === policy.fleetKey;
  const personal = policy.own.some(key => keys.includes(key) && (key !== 'BRAVE_API_KEY' || !fleet));
  if (personal || (fleet && policy.fleetOn)) return { mode: 'auto' };
  return { mode: 'duckduckgo', rebuild: !!((policy.fleetOn && policy.fleetKey) || policy.own.length) };
}
module.exports = { searchSelection };
