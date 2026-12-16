/** CLI bootstrap issues a claim and optional token under the installation's database lock. */
export function offlineOwnerInstructions(platform = process.platform): string {
  const plist = '"$HOME/Library/LaunchAgents/com.hatchabot.control-plane.plist"';
  const [stop, start] = platform === 'darwin'
    ? [`launchctl unload -w ${plist}`, `launchctl load -w ${plist}`]
    : ['systemctl --user stop hatchabot', 'systemctl --user start hatchabot'];
  return `Stop the Hatchabot service with ${stop}. Run hatchabot accounts create USERNAME --host-owner with your username and any CLI options. Then run ${start}, even if creation failed. For a manually started service, stop its process and restart it with the original command.`;
}
