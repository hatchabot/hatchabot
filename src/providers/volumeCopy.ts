/**
 * What every agent rebuilds by itself, left out of a copy of its volume as the
 * nightly backup leaves it out (scripts/backup-volumes.sh TAR_EXCLUDES, where
 * each is explained). `./`-rooted, so a project's own .npm in the workspace stays.
 */
export const STATE_CACHE_EXCLUDES = ['--exclude=./.openclaw/cache/control-ui-assets', '--exclude=./.openclaw/tmp', '--exclude=./.npm', '--exclude=./.cache/pip'];
