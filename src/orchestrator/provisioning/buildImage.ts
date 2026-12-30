import type { Host } from '../../domain/types.js';
import { imageRepository } from '../../domain/imageRepository.js';
import type { RuntimeInfo, RuntimeProvider } from '../../providers/provider.js';

/** The image an agent would be built on is not on its machine, and could not be pulled there. The message is for the person. */
export class BuildImageMissing extends Error {
  /** `transient`: its machine stopped answering during the pull, which may pass at once. */
  constructor(readonly userMessage: string, readonly transient = false) { super(userMessage); }
}

/**
 * What the image an agent is about to be built on is (`image`: its pin; none:
 * the default), pulled first when its machine does not have it (HB-2226).
 *
 * Its settings are written for the OpenClaw its label names, and `docker run`
 * pulls a missing image only after that: the first agent on each runner was
 * set up as for an OpenClaw from before 2026.8 and failed, after minutes in
 * which a Move or a Rebuild had it stopped. So those two ask this before they
 * stop anything. A machine that does not answer tells nothing
 * (`info` is empty), as before.
 */
export async function imageToBuildOn(
  provider: RuntimeProvider, host: Pick<Host, 'kind' | 'name'> | undefined, image: string | undefined, onPull: (detail: { image: string; on: string }) => void,
): Promise<{ info: RuntimeInfo; pulled: boolean }> {
  const info = await provider.currentImageInfo(image).catch((): RuntimeInfo => ({}));
  if (info.imageId || !provider.images) return { info, pulled: false };
  const runner = host && host.kind !== 'local' ? host.name : undefined;
  const on = runner ?? 'this machine';
  const got = await provider.images.pullIfMissing(image, (ref) => onPull({ image: ref, on }));
  if (got.unanswered) throw new BuildImageMissing(`The runtime image ${got.image} is not on ${on}, and ${got.problem}. Try again when it answers.`, true);
  if (got.problem) {
    // A name with no registry is an image built on this machine: nobody can pull it. Install image copies the default, never a pin.
    const cure = imageRepository(got.image).includes('/') ? `Pull it there by hand (docker pull ${got.image})`
      : image ? 'Build it there first, or put the agent back on the default image'
        : runner ? 'Put it there first (Settings → Hosts → Check, then Install image)' : 'Build it first (Settings → Advanced → Runtime images)';
    throw new BuildImageMissing(`The runtime image ${got.image} is not on ${on}, and it could not be pulled there: ${got.problem.replace(/[.\s]+$/, '')}. ${cure}, then try again.`);
  }
  return got.pulled ? { info: await provider.currentImageInfo(image).catch((): RuntimeInfo => ({})), pulled: true } : { info, pulled: false };
}
