import type { ApiClient, AgentSummary, Member, PairingRequest, PendingJoin, EventRow, HealthResult, UsageResult, ProfileSummary, HostSummary, ImageSummary, BaseImages } from './broker.js';

export type { BaseImages };

/** How a request reaches /v1: over the network (fetch, the mgmt bot) or
 *  in-process (app.inject, the web chat pane). Resolves the parsed body or
 *  throws an Error whose message is the server's `error` field. */
export type Requester = (method: string, path: string, body?: unknown) => Promise<unknown>;

/** The mgmt bot's transport: real HTTP with its cli-token. Global fetch, no deps. */
export function fetchRequester(baseUrl: string, token: string): Requester {
  return async (method, path, body) => {
    const res = await fetch(new URL(path, baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let msg = text;
      try {
        msg = JSON.parse(text).error ?? text;
      } catch {
        /* not json */
      }
      throw new Error(`${res.status} ${msg}`.trim());
    }
    const ct = res.headers.get('content-type') ?? '';
    return ct.includes('application/json') ? res.json() : res.text();
  };
}

/**
 * The concrete owner-scoped /v1 client the broker drives. The transport
 * carries the caller's identity (bearer token over HTTP, or the web session's
 * own headers via app.inject), so results are inherently scoped to that
 * account — the broker never has more authority than whoever it acts for.
 *
 * Response-shape coupling is deliberately forgiving — the control plane's
 * publicAgent already returns { id, name, slug, state, model, aiProfileId },
 * and the few list endpoints are normalized here so the broker sees clean types.
 */
export class HttpApiClient implements ApiClient {
  #request: Requester;

  constructor(requester: Requester);
  constructor(baseUrl: string, token: string);
  constructor(a: Requester | string, b?: string) {
    this.#request = typeof a === 'string' ? fetchRequester(a, b!) : a;
  }

  async #req(method: string, path: string, body?: unknown): Promise<unknown> {
    return this.#request(method, path, body);
  }

  /** One-call tools (restTools.ts) go through here: same auth, same routes. */
  async raw(method: string, path: string, body?: unknown): Promise<unknown> {
    return this.#req(method, path, body);
  }

  async listAgents(): Promise<AgentSummary[]> {
    const rows = (await this.#req('GET', '/v1/agents')) as AgentSummary[];
    return rows.map((a) => ({
      id: a.id,
      name: a.name,
      slug: a.slug,
      state: a.state,
      model: a.model,
      aiProfileId: a.aiProfileId,
      // The end_base_trial guard reads it: dropped here, it never fired for
      // the real client and the manager's own pin could be ended (B006).
      ...(a.ops ? { ops: true } : {}),
      ...(a.lastActiveAt ? { lastActiveAt: a.lastActiveAt } : {}),
      ...(a.notAnsweringSince ? { notAnsweringSince: a.notAnsweringSince } : {}),
      ...(a.hostUnreachable ? { hostUnreachable: true, ...(a.dockerDown ? { dockerDown: true } : {}) } : {}),
    }));
  }
  async getAgent(id: string): Promise<AgentSummary> {
    return (await this.#req('GET', `/v1/agents/${id}`)) as AgentSummary;
  }
  async getLogs(id: string, lines: number): Promise<string> {
    const r = (await this.#req('GET', `/v1/agents/${id}/logs?lines=${lines}`)) as unknown;
    if (typeof r === 'string') return r;
    if (r && typeof r === 'object') {
      // The real route returns { text } — the shape this method somehow never
      // handled, so every live /logs rendered raw JSON (audit 2026-09-03).
      const o = r as { text?: string; lines?: string[]; logs?: string };
      if (typeof o.text === 'string') return o.text;
      if (Array.isArray(o.lines)) return o.lines.join('\n');
      if (typeof o.logs === 'string') return o.logs;
    }
    return JSON.stringify(r);
  }
  async listMembers(id: string): Promise<Member[]> {
    return (await this.#req('GET', `/v1/agents/${id}/members`)) as Member[];
  }
  async listPairing(id: string): Promise<PairingRequest[]> {
    const r = (await this.#req('GET', `/v1/agents/${id}/pairing`)) as
      | PairingRequest[]
      | { requests?: PairingRequest[] };
    return Array.isArray(r) ? r : (r.requests ?? []);
  }
  async listAllPending(): Promise<PendingJoin[]> {
    const r = (await this.#req('GET', '/v1/pending')) as PendingJoin[];
    return Array.isArray(r) ? r : [];
  }
  async getPool(): Promise<{ availableBots: number }> {
    return (await this.#req('GET', '/v1/pool')) as { availableBots: number };
  }
  async listEvents(agentId: string | undefined, limit: number): Promise<EventRow[]> {
    const q = new URLSearchParams({ limit: String(limit) });
    if (agentId) q.set('agentId', agentId);
    return (await this.#req('GET', `/v1/events?${q.toString()}`)) as EventRow[];
  }
  async getHealth(id: string): Promise<HealthResult> {
    return (await this.#req('GET', `/v1/agents/${id}/health`)) as HealthResult;
  }
  async getUsage(id: string): Promise<UsageResult> {
    return (await this.#req('GET', `/v1/agents/${id}/usage`)) as UsageResult;
  }
  async availableModels(profileId: string): Promise<string[]> {
    const r = (await this.#req('GET', `/v1/ai-profiles/${profileId}/available-models`)) as
      | string[]
      | { models?: string[] };
    return Array.isArray(r) ? r : (r.models ?? []);
  }
  /** Its answer: a start that rebuilds answers 202 with the rebuild's operation (HB-0562). */
  async startAgent(id: string): Promise<unknown> {
    return this.#req('POST', `/v1/agents/${id}/start`, {});
  }
  async stopAgent(id: string): Promise<void> {
    await this.#req('POST', `/v1/agents/${id}/stop`, {});
  }
  /** Accepted, not done: the answer carries the rebuild's operation to follow (#127). */
  async rebuildAgent(id: string, opts?: { stoppedWaits?: boolean }): Promise<unknown> {
    return this.#req('POST', `/v1/agents/${id}/rebuild`, opts?.stoppedWaits ? { stoppedWaits: true } : {});
  }
  async setModel(id: string, model: string): Promise<string | void> {
    // The live route: OpenClaw reads the model per turn, so it applies now (PATCH only recorded it).
    const r = (await this.#req('POST', `/v1/agents/${id}/model`, { model })) as
      | { model?: string; live?: boolean; staged?: boolean; rebuild?: boolean; rebuildReason?: string; failed?: boolean; classDetached?: boolean | 'pending'; limitsKept?: { why?: string } }
      | null;
    // How it was applied, as the app says it: resolving with nothing turned
    // a refused or waiting change into a plain ✅ (audit #077).
    if (!r || typeof r !== 'object') return;
    const m = r.model ?? model;
    // It left its class, and its container kept the class's memory limits:
    // worded from the reason the server sends beside its sentence (limitsKept).
    // Or whether it leaves its class waits for a change of that class
    // being applied (classDetached 'pending'). Said with a refusal too.
    const kept = (r.classDetached === 'pending' ? ' Its class is applying a change; whether it leaves the class is decided after.' : '')
      + (r.limitsKept ? ` It left its class, but its container kept its old memory limits (${r.limitsKept.why || 'not applied'}); a rebuild applies them.` : '');
    if (r.live) return `It answers on ${m} from its next message.${kept}`;
    if (r.staged) return `It is stopped: ${m} is written to it and applies when it next starts.${kept}`;
    if (r.rebuild) return `${r.rebuildReason ?? `${m} applies on its next rebuild.`} Use rebuild_agent to apply it now.${kept}`;
    if (r.failed) throw new Error(`its runtime did not take ${m}, so it still answers on its old model. The change is recorded: rebuild_agent applies it, or try set_model again.${kept}`);
    return `Recorded, but not on the agent yet (it was busy or not running): ${m} applies at its next rebuild or start.${kept}`;
  }
  /** problem: what Confirm would refuse it with (null: it would take it); offered: the source's menu. */
  async modelCheck(id: string, model: string): Promise<{ from: string; evidence: string; warnings: string[]; downgrade: boolean; problem?: string | null; offered?: string[] }> {
    return (await this.#req('GET', `/v1/agents/${id}/model-check?model=${encodeURIComponent(model)}`)) as { from: string; evidence: string; warnings: string[]; downgrade: boolean; problem?: string | null; offered?: string[] };
  }
  async approvePairing(id: string, code: string): Promise<void> {
    await this.#req('POST', `/v1/agents/${id}/pairing/approve`, { code });
  }
  async denyPairing(id: string, code: string): Promise<void> {
    await this.#req('POST', `/v1/agents/${id}/pairing/deny`, { code });
  }
  async removeMember(id: string, userId: string): Promise<void> {
    await this.#req('DELETE', `/v1/agents/${id}/members/${encodeURIComponent(userId)}`);
  }

  // ---- authoring ----------------------------------------------------------

  async listProfiles(): Promise<ProfileSummary[]> {
    const rows = (await this.#req('GET', '/v1/ai-profiles')) as ProfileSummary[];
    return rows.map((p) => ({ id: p.id, name: p.name, vendor: p.vendor, model: p.model }));
  }
  async listHosts(): Promise<HostSummary[]> {
    const rows = (await this.#req('GET', '/v1/hosts')) as HostSummary[];
    return rows.map((h) => ({ id: h.id, name: h.name, kind: h.kind }));
  }
  async createAgent(body: {
    name: string;
    persona?: string;
    aiProfileId: string;
    hostId: string;
    /** false: web only, no Telegram bot (the server's default is a bot). */
    telegram?: boolean;
  }): Promise<AgentSummary> {
    return (await this.#req('POST', '/v1/agents', body)) as AgentSummary;
  }
  async getFile(id: string, name: string): Promise<{ content: string; revision?: string | null }> {
    const r = (await this.#req('GET', `/v1/agents/${id}/files/${encodeURIComponent(name)}`)) as {
      content?: string; revision?: string | null;
    };
    return { content: r.content ?? '', revision: r.revision };
  }
  async putFile(id: string, name: string, content: string, expected?: string | null): Promise<void> {
    await this.#req('PUT', `/v1/agents/${id}/files/${encodeURIComponent(name)}`, { content, ...(expected === undefined ? {} : { expectedRevision: expected }) });
  }
  async patchAgent(
    id: string,
    body: { persona?: string; parameters?: Array<Record<string, unknown>> },
  ): Promise<void> {
    await this.#req('PATCH', `/v1/agents/${id}`, body);
  }

  // ---- images -------------------------------------------------------------

  async getRuntime(): Promise<{ imageVersion?: string; npmLatest?: string; upgradeAvailable: boolean; upgradeBuildable?: boolean; upgradeNeedsSharedEmbedder?: boolean }> {
    return (await this.#req('GET', '/v1/runtime')) as {
      imageVersion?: string;
      npmLatest?: string;
      upgradeAvailable: boolean;
      upgradeBuildable?: boolean;
      upgradeNeedsSharedEmbedder?: boolean;
    };
  }
  async listImages(): Promise<{ base: string; images: ImageSummary[] }> {
    return (await this.#req('GET', '/v1/images')) as { base: string; images: ImageSummary[] };
  }
  async imageLog(name: string): Promise<{ status: string; error?: string; log: string }> {
    return (await this.#req('GET', `/v1/images/${encodeURIComponent(name)}/log`)) as {
      status: string;
      error?: string;
      log: string;
    };
  }
  async buildImage(body: { name: string; dockerfile: string; base?: string }): Promise<void> {
    await this.#req('POST', '/v1/images', body);
  }
  async rebuildImage(name: string, base?: string): Promise<void> {
    await this.#req('POST', `/v1/images/${encodeURIComponent(name)}/rebuild`, base ? { base } : {});
  }
  async listBaseImages(): Promise<BaseImages> {
    return (await this.#req('GET', '/v1/runtime/images')) as BaseImages;
  }
  async baseBuild(): Promise<{ running?: boolean; version?: string; candidate?: boolean; ok?: boolean; error?: string; log?: string }> {
    return (await this.#req('GET', '/v1/runtime/build')) as { running?: boolean; ok?: boolean; error?: string; log?: string };
  }
  async buildBaseCandidate(version?: string, packages?: string[]): Promise<void> {
    await this.#req('POST', '/v1/runtime/build', { version, candidate: true, ...(packages?.length ? { packages } : {}) });
  }
  async setAgentImage(id: string, image: string | null): Promise<void> {
    await this.#req('PATCH', `/v1/agents/${id}`, { image });
  }
  /** What the server says the Delete left behind (a runner's image stays on that runner, HB-1572), for the card's answer. */
  async removeImage(name: string): Promise<string | void> {
    const res = (await this.#req('DELETE', `/v1/images/${encodeURIComponent(name)}`)) as { note?: unknown } | null;
    return typeof res?.note === 'string' && res.note ? res.note : undefined;
  }

  // 2026-09-30: llmStatus/llmComplete removed — their /v1/mgmt/llm routes
  // went with the management proxy in v2.0.0, so nothing could answer them.

  /** Phase-A presence: tell the control plane this bot is alive and how it's
   *  armed, so the web UI can show a real card instead of guessing. */
  async heartbeat(hb: {
    botUsername: string;
    mode: 'read-only' | 'read-write';
    llm?: string;
    allowlisted: number;
  }): Promise<void> {
    await this.#req('POST', '/v1/mgmt/heartbeat', hb);
  }
}
