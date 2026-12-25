/** Permitted nesting paths, outer first. The reverse files/reservation edge is a try. */
export const LOCK_ORDER = [
  ['checkpointGate', 'rebuildGate', 'reservation'],
  ['reservation', '#nameTurns'],
  ['reservation', 'gitAccessTurns'],
  ['reservation', 'connectionChains'],
  ['reservation', 'capSyncs'],
  ['reservation', 'sampling'],
  ['reservation', 'limitApplies'],
  ['waking', 'reservation', 'limitApplies'],
  ['limitApplies', 'channelConfigTurns'],
  ['reservation', 'agentsMdTurns'],
  ['reservation', 'channelConfigTurns'],
  ['reservation', 'rowLocks'],
  ['reservation', 'recipeBuilds'],
  ['recipeBuilds', 'recipeBuilds'],
  ['imageClaims', 'imageTurns'],
  ['imageTurns', 'imageTurns'],
  ['definitionSlots', 'agentsMdTurns', 'reservation'],
  ['pastedBotTurns', 'reservation'],
  ['appAccountLocks', 'reservation'],
  ['operatorFanout', 'reservation', 'agentsMdTurns'],
  ['vaultChains', 'grantChain'],
  ['classQueues', 'classQueues'],
  ['limitsAfterRestart', 'limitApplies'],
  ['modelSlots', 'modelApplies'],
] as const;

export type OrderedLock = (typeof LOCK_ORDER)[number][number];
