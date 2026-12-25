import { NO_SUCH_CONTAINER, type DockerClient } from './dockerClient.js';
import { DOORMAN_ALIAS, DOORMAN_CONSOLE_PORT, DOORMAN_DOOR_PORT, doormanRoutes, doormanScript, HOST_ALIAS } from './doorman.js';
import { ProviderError, type ExecResult, type OpsJails } from './provider.js';

type JailSpec = Parameters<OpsJails['ensureOpsJail']>[0];

interface JailOptions {
  agentContainer: (opts: JailSpec) => string;
  hostAliasTarget: () => Promise<string>;
  withEnvFile: (env: Record<string, string>, run: (flags: string[]) => Promise<ExecResult>) => Promise<ExecResult>;
}

export class DockerOpsJails implements OpsJails {
  constructor(
    private readonly client: DockerClient,
    private readonly prefix: string,
    private readonly image: string,
    private readonly options: JailOptions,
  ) {}

  /** One jail per management agent: `<prefix>-ops-<agent>`, `--internal` so it
   *  has no route off this machine, with exactly two containers on it — the
   *  agent and its doorman. */
  networkName(agentId: string): string { return `${this.prefix}-ops-${agentId.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`; }
  #doormanName(agentId: string): string { return `${this.prefix}-doorman-${agentId.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`; }

  async ensureOpsJail(opts: JailSpec) {
    const agentContainer = this.options.agentContainer(opts);
    const network = this.networkName(opts.agentId);
    if ((await this.client.run(['network', 'inspect', network])).code !== 0) {
      // Traffic between containers is ALLOWED here, unlike the shared jail it
      // replaces — the only other container on this network is the agent's own
      // doorman, and the agent must be able to reach it.
      const made = await this.client.run([
        'network', 'create', '--driver', 'bridge', '--internal',
        '--label', 'hatchabot.role=ops', '--label', `hatchabot.agent=${opts.agentId}`, network,
      ]);
      if (made.code !== 0 && (await this.client.run(['network', 'inspect', network])).code !== 0) {
        throw new ProviderError(`docker network create failed: ${made.stderr.slice(-500)}`, 'Could not create the management agent’s network.');
      }
    }
    // The doorman is replaced on every build: its routes carry the ports.
    const name = this.#doormanName(opts.agentId);
    await this.client.run(['rm', '-f', name]);
    const routes = JSON.stringify(doormanRoutes({ opsPort: opts.opsPort, agentContainer, embedPort: opts.embedPort }));
    const alias = await this.options.hostAliasTarget();
    // Its key is one line (base64url): the env file holds it as it is, and the doorman's own command runs unchanged.
    const runDoorman = () => this.options.withEnvFile(opts.doormanKey ? { DOORMAN_KEY: opts.doormanKey } : {}, (keyFlag) => this.client.run([
      'run', '-d', '--name', name,
      '--network', network, '--network-alias', DOORMAN_ALIAS,
      // Maps to this machine on every platform — the one thing the doorman may reach.
      '--add-host', `${HOST_ALIAS}:${alias}`,
      '--restart', 'unless-stopped',
      '--label', 'hatchabot.role=doorman', '--label', `hatchabot.agent=${opts.agentId}`,
      // The console's way in, on this machine's loopback only.
      '-p', `127.0.0.1:${opts.consolePort}:${DOORMAN_CONSOLE_PORT}`,
      '--memory', '128m', '--pids-limit', '64', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '-e', `DOORMAN_ROUTES=${routes}`,
      ...keyFlag,
      '--entrypoint', 'node',
      this.image, '-e', doormanScript(),
    ]));
    // A doorman of a previous install (the uninstall never knew it) may still
    // hold this console port: a MacBook reinstall failed on it (2026-09-25).
    // Only a doorman of THIS prefix that serves another agent is an orphan.
    const evictOrphan = async (): Promise<boolean> => {
      const holder = await this.client.run(['ps', '-q', '--filter', `publish=${opts.consolePort}`, '--filter', 'label=hatchabot.role=doorman']);
      let evicted = false;
      for (const id of holder.stdout.trim().split(/\s+/).filter(Boolean)) {
        const who = await this.client.run(['inspect', id, '--format', '{{.Name}} {{ index .Config.Labels "hatchabot.agent" }}']);
        const [cname = '', agent = ''] = who.stdout.trim().split(/\s+/);
        if (cname.replace(/^\//, '').startsWith(`${this.prefix}-doorman-`) && agent !== opts.agentId) {
          await this.client.run(['rm', '-f', id]);
          evicted = true;
        }
      }
      return evicted;
    };
    const taken = (r: ExecResult) => r.code !== 0 && /port is already allocated/i.test(r.stderr);
    // The jail network is internal, so Docker binds the published console port
    // only when the doorman joins the bridge: the clash shows up at either step.
    const bringUp = async () => {
      const run = await runDoorman();
      if (run.code !== 0) return { step: 'run' as const, res: run };
      // It reaches this machine through an ordinary network; the jail itself has
      // no route out, so this is the doorman's alone.
      const connect = await this.client.run(['network', 'connect', 'bridge', name]);
      if (connect.code !== 0 && !/already exists/i.test(connect.stderr)) return { step: 'connect' as const, res: connect };
      return undefined;
    };
    let failed = await bringUp();
    if (failed && taken(failed.res)) {
      await this.client.run(['rm', '-f', name]);
      if (await evictOrphan()) failed = await bringUp();
    }
    if (failed) {
      await this.client.run(['rm', '-f', name]);
      throw failed.step === 'run'
        ? new ProviderError(`doorman failed: ${failed.res.stderr.slice(-500)}`, 'Could not start the management agent’s doorman container.')
        : new ProviderError(`doorman network connect failed: ${failed.res.stderr.slice(-500)}`, 'Could not connect the management agent’s doorman to this machine.');
    }
    return { network, doorHost: DOORMAN_ALIAS, doorPort: DOORMAN_DOOR_PORT };
  }

  async doormanAddresses(agentId: string): Promise<string[]> {
    const res = await this.client.run(['inspect', this.#doormanName(agentId), '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}']);
    if (res.code !== 0) {
      // Docker says it is not there: no doorman. Any other failure (the
      // daemon or the runner not answering) says nothing of it, and the door
      // tells a peer only that doorman could name to try again (HB-1980 review).
      if (NO_SUCH_CONTAINER.test(res.stderr)) return [];
      throw new ProviderError(`doorman read failed: ${res.stderr.slice(-500)}`, 'Could not read the management agent’s doorman.');
    }
    return res.stdout.trim().split(/\s+/).filter((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip));
  }

  async removeOpsJail(agentId: string): Promise<void> {
    await this.client.run(['rm', '-f', this.#doormanName(agentId)]);
    await this.client.run(['network', 'rm', this.networkName(agentId)]);
  }
}
