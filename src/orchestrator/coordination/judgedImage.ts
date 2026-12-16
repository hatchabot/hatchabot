/**
 * The image a source switch's check judged its rebuild on, kept for the
 * rebuild that follows (HB-1763, HB-1772).
 *
 * A switch onto a Claude plan, for a model that needs a newer OpenClaw there,
 * checks the model against the image the agent's rebuild would land on (its
 * own pin, or the fleet default): `RuntimeRead` of kind `image`, the tag and
 * the id it named then. Every switch reads that image again just before it is
 * written (`imageMoved`): a tag that names another image now is refused,
 * nothing changed. Once written, the image judged is kept on the agent
 * (`agent_holds` kind `judged-image`, as JSON) in the switch's own
 * transaction, so the rebuild after it, however it comes (at once, a Rebuild
 * pressed later, the start or wake that owes it, after a restart), judges a
 * moved image again before anything is stopped and refuses one that cannot
 * run the model (`imageNotJudged` in provisioning/rebuild.ts). A rebuild that
 * made its container lets go of the one it judged; a switch whose check read
 * no image (not a Claude plan, or a model with no OpenClaw minimum) lets go
 * of an earlier one. A model chosen while a rebuild is waited for (a switch's,
 * or the one a stopped agent's next start makes) is judged on the image that
 * rebuild lands on, and that read is kept the same way, marked as a model's
 * (`by`), in the model's own write (HB-1787).
 */
import type { Agent, AIProfile } from '../../domain/types.js';
import { modelLandsOn, type RuntimeRead } from '../../domain/modelOptions.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import { filesReplacingCount, REMAKES_RUNTIME, type OpKind } from './operations.js';
import type { Store } from '../../store/store.js';

/**
 * The image a check judged a rebuild on: its tag (null: the fleet default) and
 * the id it named, when read. `by`: 'model' when a model's check judged it
 * (HB-1787), so a rebuild that refuses says what was checked; none: a source
 * switch's.
 */
export interface JudgedImage { image: string | null; imageId?: string; by?: 'model' }

/** The image a check read, as a rebuild takes it; none when it read no image (the running container, or nothing). */
export function judgedImageOf(read: RuntimeRead | undefined): JudgedImage | undefined {
  return read?.kind === 'image' ? { image: read.image, ...(read.imageId ? { imageId: read.imageId } : {}) } : undefined;
}

/**
 * In the transaction that writes a source switch: the image its check read
 * kept for its rebuild, or, when it read none, an earlier switch's let go.
 */
export function keepJudgedImage(store: Pick<Store, 'setAgentHold' | 'clearAgentHold'>, agentId: string, read: RuntimeRead | undefined): void {
  const judged = judgedImageOf(read);
  if (judged) store.setAgentHold(agentId, 'judged-image', JSON.stringify(judged));
  else store.clearAgentHold(agentId, 'judged-image');
}

/**
 * In the transaction that writes a model chosen while a rebuild is waited for
 * (modelLandsOn, HB-1787): the image its check read kept for that rebuild,
 * marked as a model's. A check that read no image (a model with no OpenClaw
 * minimum, or not a Claude plan) lets go of nothing: a switch's kept image
 * stands, and the rebuild judges the model the agent runs then against it.
 */
export function keepModelJudgedImage(store: Pick<Store, 'setAgentHold'>, agentId: string, read: RuntimeRead | undefined): string | undefined {
  const judged = judgedImageOf(read);
  if (!judged) return;
  const raw = JSON.stringify({ ...judged, by: 'model' });
  store.setAgentHold(agentId, 'judged-image', raw);
  return raw;
}

/**
 * The image kept for an agent's rebuild, and the hold's value as read (the
 * rebuild that made its container lets go of only that one), or undefined.
 * A value that cannot be read is judged again: no id, so the rebuild judges
 * the image it would land on as it is then.
 */
export function judgedImageHeld(store: Pick<Store, 'agentHold'>, agentId: string): { judged: JudgedImage; raw: string } | undefined {
  const raw = store.agentHold(agentId, 'judged-image');
  if (raw === undefined) return undefined;
  try {
    const v = JSON.parse(raw) as { image?: unknown; imageId?: unknown; by?: unknown };
    if (v && typeof v === 'object' && (v.image === null || typeof v.image === 'string')) {
      return { judged: { image: v.image, ...(typeof v.imageId === 'string' && v.imageId ? { imageId: v.imageId } : {}), ...(v.by === 'model' ? { by: 'model' as const } : {}) }, raw };
    }
  } catch { /* judged again, below */ }
  return { judged: { image: null }, raw };
}

/**
 * The image a check read, read again just before its write: the tag (the
 * fleet default, or the agent's own) now names another image than the one
 * judged, so the verdict is not about what the rebuild after it would build
 * on (HB-1713 review 1). An id not read either time tells nothing, as an
 * unanswered check passes.
 */
export async function imageMoved(provider: Pick<RuntimeProvider, 'currentImageInfo'>, read: RuntimeRead | undefined): Promise<boolean> {
  if (read?.kind !== 'image' || !read.imageId) return false;
  let now: string | undefined;
  try { now = (await provider.currentImageInfo(read.image ?? undefined)).imageId; } catch { now = undefined; }
  return !!now && now !== read.imageId;
}

/**
 * imageMoved on the agent's machine, asked only when the check read an image
 * by its id: no machine is looked up for a check that read none (a switch
 * onto an API key, or the running container). A machine no longer known here
 * (its row gone: providerFor throws) tells nothing, as an unanswered read, so
 * a "Move agents here" or a "Migrate all off" is not ended by it
 * (HB-1772 review 1).
 */
export async function imageMovedOn(
  providerFor: (hostId: string) => Pick<RuntimeProvider, 'currentImageInfo'>,
  hostId: string | undefined,
  read: RuntimeRead | undefined,
): Promise<boolean> {
  if (read?.kind !== 'image' || !read.imageId || !hostId) return false;
  let provider: Pick<RuntimeProvider, 'currentImageInfo'>;
  try { provider = providerFor(hostId); } catch { return false; }
  return imageMoved(provider, read);
}

/** A switch refused because the image its check read moved before it was written: nothing changed. */
export const IMAGE_MOVED_DURING_CHECK = 'the runtime image it would be rebuilt on changed during the check; try again';

/** A rebuild can run directly or through an operation. Its reservation counts the start,
 * and the completed operation catches one already under way when the read began.
 * Capture it before inspecting the container and compare it in the write transaction. */
export function containerGeneration(store: Pick<Store, 'listOperations'>, id: string): string {
  const last = store.listOperations([id]).find(op => op.finishedAt && REMAKES_RUNTIME[op.kind as OpKind]);
  return JSON.stringify([filesReplacingCount(id), last?.id]);
}

export function containerRemade(store: Pick<Store, 'listOperations'>, id: string, read?: RuntimeRead): boolean {
  return read?.kind === 'container' && read.generation !== undefined && containerGeneration(store, id) !== read.generation;
}

/** Inputs that determine a model's destination before the asynchronous compatibility check. */
export function modelDestinationKey(a: Agent, p: AIProfile, classModel?: string): string {
  return JSON.stringify([a.aiProfileId, a.hostId, a.runtimeRef, a.image, classModel ?? a.model,
    !!modelLandsOn(a), p.id, p.kind, p.vendor, classModel ?? p.model, classModel ? undefined : p.models]);
}

export const MACHINE_GONE = 'its machine is no longer known';
export const MODEL_DESTINATION_CHANGED = 'Its source, model or rebuild destination changed during the check. Try again.';
export const IMAGE_UNANSWERED = 'Its machine did not report the image version. The rebuild will check again.';
