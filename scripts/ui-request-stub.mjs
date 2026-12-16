// The broad suite has a route fixture for each of its formerly grandfathered requests.
export const legacyRequests = [];

// The minimum shapes shared by scenario-specific successful answers. Individual
// scenarios exercise richer states (including empty collections and optional fields).
export function checkReadShape(path, body) {
  const arrays = { '/v1/agents': ['id', 'name'], '/v1/ai-profiles': ['id', 'name'], '/v1/hosts': ['id', 'name'] };
  const rows = arrays[path];
  if (rows) {
    if (!Array.isArray(body) || body.some(row => !rows.every(key => typeof row?.[key] === 'string')))
      return 'expected rows with ' + rows.join(' and ');
  }
  if (/^\/v1\/agents\/[^/]+\/members$/.test(path) && !Array.isArray(body)) return 'expected a member list';
  const lists = {
    '/v1/images': 'images', '/v1/backups': 'backups', '/v1/connections': 'connections',
    '/v1/backups/readiness': 'agents', '/v1/proposals': 'pending',
  };
  if (lists[path] && !Array.isArray(body?.[lists[path]])) return 'expected an array in ' + lists[path];
  if (path === '/v1/account' && typeof body?.ownerId !== 'string') return 'expected ownerId';
}

// Embedded in the page before its scripts start. Keep this function self-contained.
export function installRecorder(window, exceptions, readShape) {
  window.__missing = new Set();
  window.__scenario = '(page load)';
  const used = new Set();
  window.__unusedExceptions = name => exceptions.filter(key => key.startsWith(name + ' ') && !used.has(key));
  const unknown = (method, path) => {
    const key = window.__scenario + ' ' + method + ' ' + path;
    if (exceptions.includes(key)) {
      used.add(key);
      return method === 'GET' ? {} : { ok: true };
    }
    window.__missing.add(key);
    throw new Error('Unscripted UI request: ' + key);
  };
  window.__missingShotRead = path => unknown('GET', path);
  const stubFetch = window.fetch;
  const request = (input, init) => {
    const url = String(typeof input === 'string' ? input : input.url);
    const method = (init?.method || input.method || 'GET').toUpperCase();
    return { url, path: url.split('?')[0], method };
  };
  const parseBody = init => { try { return JSON.parse(init.body); } catch { return init.body; } };
  const baseReply = async (input, init = {}) => {
    const { url, path, method } = request(input, init);
    const body = parseBody(init);
    const json = (b, status = 200) => {
      if (method === 'GET' && status >= 200 && status < 300) {
        const problem = readShape(path, b);
        if (problem) window.__missing.add(window.__scenario + ' GET ' + path + ': ' + problem);
      }
      if (status === 204) return new Response(null, { status });
      return new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    };
    // Scripted answers: window.__answer['POST /v1/x'] = [{ status, body }, …], taken in order.
    const q = (window.__answer || {})[method + ' ' + path];
    // { reject: 'Failed to fetch' }: the request never reached the server (fetch rejects).
    if (q && q.length) { const a = q.shift(); if (a.reject) throw new TypeError(a.reject); return json(a.body ?? {}, a.status ?? 200); }
    // A scenario may model a route across several presses. Scripted one-off errors
    // and delayed answers above take precedence, including during a retry.
    const route = window.__routes?.[method + ' ' + url] ?? window.__routes?.[method + ' ' + path];
    if (route) return json(typeof route.body === 'function' ? route.body(body) : route.body, route.status);
    if (method === 'GET') {
      if (Object.hasOwn(window.__override, path)) return json(window.__override[path]);
      return stubFetch(input, init);
    }
    return json(unknown(method, path));
  };
  let dispatch, replies;
  Object.defineProperty(window, '__reply', {
    get: () => dispatch,
    set: reply => {
      if (!replies.has(reply)) throw new Error('Register a method and path with __intercept');
      dispatch = reply;
    },
  });
  const pending = new Set();
  window.__pendingReplies = pending;
  const track = async work => {
    pending.add(work);
    try { return await work; } finally { pending.delete(work); }
  };
  const ended = () => new DOMException('Scenario ended', 'AbortError');
  const held = new Set();
  window.__cancelReplies = () => { for (const cancel of held) cancel(); };
  // A manual gate can stay closed if an assertion interrupts its scenario.
  window.__heldReply = start => {
    let cancel;
    const reply = new Promise((resolve, reject) => {
      cancel = () => reject(ended());
      held.add(cancel);
      start(resolve, reject);
    });
    const release = () => held.delete(cancel);
    reply.then(release, release);
    return reply;
  };
  // Keep the body in the scenario ledger after headers arrive. Aborting a held
  // source errors the stream itself, including a read already underway on a clone.
  window.__fixtureStream = (source, strategy, { held: manual = false } = {}) => {
    const reader = new ReadableStream(source, strategy).getReader();
    let abort, cancelling;
    const release = () => { pending.delete(reader); held.delete(abort); };
    const cancelSource = reason => {
      held.delete(abort);
      return cancelling ??= reader.cancel(reason).finally(release);
    };
    const stream = new ReadableStream({
      start(controller) {
        abort = () => {
          const reason = ended();
          controller.error(reason);
          cancelSource(reason).catch(err => window.__missing.add(String(err)));
        };
        pending.add(reader);
        if (manual) held.add(abort);
        // The source can error even when the consumer has not asked for a chunk.
        reader.closed.catch(err => { controller.error(err); release(); });
      },
      async pull(controller) {
        const { done, value } = await reader.read();
        if (cancelling) return;
        if (done) { controller.close(); release(); }
        else controller.enqueue(value);
      },
      cancel: cancelSource,
    }, { highWaterMark: 0 });
    return stream;
  };
  window.__resetReplies = () => {
    window.__cancelReplies();
    window.__answer = {}; window.__routes = {}; window.__override = {};
    const current = replies = new WeakSet();
    dispatch = async (...args) => {
      if (current !== replies) throw ended();
      return baseReply(...args);
    };
    replies.add(dispatch);
    window.__confirmAnswer = true; window.__confirmByHand = false; window.__promptAnswer = null;
    window.__confirms = []; window.__calls = []; window.__movedResult = true;
  };
  window.__resetReplies();
  window.__intercept = (keys, handler) => {
    const previous = window.__reply, current = replies;
    const exact = new Set([].concat(keys));
    const reply = (input, init = {}) => {
      if (current !== replies) return Promise.reject(ended());
      const { url, path, method } = request(input, init);
      return exact.has(method + ' ' + path) || exact.has(method + ' ' + url)
        ? handler(input, init) : previous(input, init);
    };
    replies.add(reply); dispatch = reply;
  };
  Object.defineProperty(window, 'fetch', { configurable: false, writable: false, value: async (input, init = {}) => {
    window.__calls.push({ ...request(input, init), body: parseBody(init), headers: init.headers || {} });
    return track(window.__reply(input, init));
  } });
}
