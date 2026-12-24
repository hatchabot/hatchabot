import type { FastifyInstance } from 'fastify';
import type { SessionAccess } from '../apiDeps.js';
import type { RouteContext } from '../routeContext.js';
import { requestIsHttps, sessionValue } from '../signIn/sessionCookie.js';
import { isPublic } from '../trust.js';

/**
 * The app's config: GET /v1/config (HB-0808 step 15 part B). What the
 * sign-in screen and the page read before anything else, served before
 * anyone has signed in, at the public address too (src/api/publicRoutes.ts:
 * 'open'). Which listener the request arrived on decides what it may see
 * (`publicConfigView`, src/orchestrator/reach/appConfig.ts); the rest is the
 * reach service's (`ctx.reach.config`). No hook.
 */
export function registerConfigRoutes(app: FastifyInstance, ctx: RouteContext, sessions: SessionAccess): void {
  const { config } = ctx.reach;
  app.get<{ Querystring: { agentRoom?: string } }>('/v1/config', async (req, reply) => {
    // A fresh browser with no credentials can go straight to the sign-in form.
    // An open install already sets req.principal. The account route checks any credential supplied.
    const signInRequired = !!sessions.principalFromCookieHeader && !req.principal && !req.headers.authorization && !sessionValue(req);
    reply.header('cache-control', 'no-store');
    const fromPublic = isPublic(req);
    // This open route runs before ordinary authentication. Check the same cookie
    // and public pass as other open routes that show a signed-in person's data.
    const wantsRoom = req.query.agentRoom === '1';
    const cookiePrincipal = (fromPublic || wantsRoom) && req.headers.cookie
      && sessions.principalFromCookieHeader?.(req.headers.cookie, requestIsHttps(req));
    const principal = fromPublic ? cookiePrincipal : req.principal ?? cookiePrincipal;
    const signedIn = !!(fromPublic && principal && sessions.publicAccess && !sessions.publicAccess.refuseSession(req.raw, principal.ownerId));
    const agentRoom = wantsRoom && principal && (!fromPublic || signedIn)
      ? ctx.lifecycle.capacity.room(principal.ownerId) : undefined;
    return { ...config.view(fromPublic, signedIn), signInRequired, agentRoom };
  });
}
