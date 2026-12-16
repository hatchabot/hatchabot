import { parseAst } from 'vite';

// A dynamic value occupies one route parameter. It cannot stand for a route name,
// an arbitrary suffix, a method, or the entire URL.
const param = ':value';
const unresolved = '<unresolved>';
const join = (left, right) => left.flatMap(a => right.map(b => a + b));
const prop = (node, key) => node?.properties?.find(p => (p.key?.name ?? p.key?.value) === key)?.value;
// Only the last spread, computed key or explicit method can determine the verb.
const methodProperty = options => options?.properties?.findLast(p => p.type === 'SpreadElement' ||
  p.computed || (p.key.name ?? p.key.value) === 'method');

function index(files) {
  const nodes = [];
  function visit(node, file, scope, binding) {
    if (!node?.type) return;
    if (node.type === 'FunctionDeclaration' && node.id) scope.values.set(node.id.name, node);
    if (/Function/.test(node.type) || node.type === 'BlockStatement') {
      scope = { parent: scope, values: new Map(), fn: node.id?.name ?? binding ?? scope.fn, params: node.params, definition: node };
    }
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) scope.values.set(node.id.name, node.init);
    // These destructurings and loops unpack keys from page state, rather than
    // accepting a URL fragment from a caller.
    if (node.type === 'VariableDeclarator' && ['bp', 'archivePending', 'applyModelState'].includes(node.init?.name)) {
      for (const p of node.id.properties ?? []) {
        if (['agent', 'panel', 'id', 'profileId'].includes(p.key?.name)) scope.values.set(p.value.name, param);
      }
    }
    if (node.type === 'ForOfStatement') {
      scope = { parent: scope, values: new Map(), fn: scope.fn };
      const pattern = node.left.declarations?.[0]?.id;
      if (pattern?.name === 'id' && ['ids', 'toRebuild'].includes(node.right.name)) scope.values.set('id', param);
      if (pattern?.elements?.[1]?.name === 'kind' && node.right.callee?.object?.name === 'kinds') scope.values.set('kind', param);
    }
    nodes.push({ node, file, scope });
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(n => visit(n, file, scope));
      else if (child?.type) {
        const name = node.type === 'VariableDeclarator' && child === node.init ? node.id.name :
          node.type === 'MethodDefinition' && child === node.value ? node.key.name : undefined;
        visit(child, file, scope, name);
      }
    }
  }
  for (const file of files) visit(parseAst(file.code), file, { values: new Map() });
  return nodes;
}

// Tokenize start tags before reading their attributes, including quoted values
// containing spaces or ">". Template expression markers survive this pass.
function resourceAttributes(markup) {
  const attributes = [];
  for (const [tag] of markup.matchAll(/<[a-z][\w:-]*(?:[^'"<>]|"[^"]*"|'[^']*')*>/gi)) {
    for (const [, name, double, single, bare] of tag.matchAll(/\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      if (/^(src|href|action)$/i.test(name)) attributes.push([name.toLowerCase(), double ?? single ?? bare ?? '']);
    }
  }
  return attributes;
}

function staticResource(url, at) {
  return /^(?:\/(?!\/)|app\/)/.test(url)
    ? [{ method: 'GET', path: ('/' + url.replace(/^\//, '')).split(/[?#]/)[0], at, expr: url }] : [];
}

export function markupRequests(markup, at) {
  return resourceAttributes(markup).flatMap(([, url]) => staticResource(url, at));
}

export function pageRequests(files) {
  const nodes = index(files);
  const owners = new Map(nodes.map(e => [e.node, e]));
  const calls = nodes.filter(({ node }) => node.type === 'CallExpression');
  const requests = [];
  // Values passed by a page action, whether called directly or from generated markup.
  const argumentsFor = (fn, i, file, definition) => calls.filter(entry => !file || entry.file === file).flatMap(({ node, scope }) => {
    if (fn && node.callee.name === fn) {
      for (let at = scope; definition && at; at = at.parent) {
        if (at.values.has(fn)) {
          if (at.values.get(fn) !== definition) return [];
          break;
        }
      }
      return [node.arguments[i]];
    }
    if (node.callee.name === 'onAction' && node.arguments[1]?.value === fn)
      return node.arguments[2]?.elements?.[i] ? [node.arguments[2].elements[i]] : [];
    return [];
  });
  const pools = nodes.find(({ node }) => node.type === 'VariableDeclarator' && node.id.name === 'POOL_UI')?.node.init;
  // Include the hrefs served by the file browser, the console iframe and QR
  // images, plus method/path objects the server gives recommendation buttons.
  const sources = [...calls];
  for (const entry of nodes) {
    const { node, file } = entry;
    if (node.type === 'TaggedTemplateExpression' && node.tag.name === 'html') {
      const template = node.quasi;
      const markup = template.quasis.map((q, i) => (i ? '\0' + (i - 1) + '\0' : '') + q.value.cooked).join('');
      for (const [attr, value] of resourceAttributes(markup)) {
        if (/^(?:#|https?:|data:|blob:|mailto:)/.test(value)) continue;
        if (!value.includes('\0')) {
          requests.push(...staticResource(value, file.name));
          continue;
        }
        const pieces = value.split(/\0(\d+)\0/);
        const expressions = pieces.filter((_, i) => i % 2).map(i => template.expressions[Number(i)]);
        // These hrefs link out to channel providers and help pages. Their enclosing
        // branches validate the URL or the provider constructs it.
        const expr = file.code.slice(expressions[0].start, expressions[0].end);
        if (attr === 'href' && /^(?:[cb]\.addToServerUrl|[c]\.deepLink|data\.(deepLink|link)|[lm]\.(url|link)|tailnet\.url|d\.source|appConfig\.managed\.supportUrl|tgWebLink\(.*\))$/.test(expr)) continue;
        sources.push({ ...entry, requestArg: { ...template, expressions,
          quasis: pieces.filter((_, i) => !(i % 2)).map(cooked => ({ value: { cooked } })) } });
      }
    }
    if (node.type === 'ObjectExpression' && file.name === 'recommendations.ts' && prop(node, 'path')) {
      sources.push({ ...entry, requestArg: prop(node, 'path'), givenMethod: prop(node, 'method') });
    }
    if (node.type === 'ArrowFunctionExpression' && entry.scope.fn === 'dl' && file.name === 'sheet.js')
      sources.push({ ...entry, requestArg: node.body });
    if (node.type === 'ReturnStatement' && entry.scope.fn === 'consoleViewUrl')
      sources.push({ ...entry, requestArg: node.argument });
    if (node.type === 'AssignmentExpression' && node.left.property?.name === 'src' &&
        node.right.type === 'TemplateLiteral' && node.right.quasis[0].value.cooked?.startsWith('/'))
      sources.push({ ...entry, requestArg: node.right });
    if (node.type === 'VariableDeclarator' && file.name === 'console.js' && entry.scope.fn === 'openGuestConsole' && node.id.name === 'url')
      sources.push({ ...entry, requestArg: node.init });
  }
  for (const { node, scope, file, requestArg, givenMethod } of sources) {
    const name = requestArg ? 'resource' : node.callee.name ?? node.callee.property?.name;
    // run() invokes a work callback with an AbortSignal. Its body contains the actual request.
    if (file.name === 'sheetstate.js' && scope.fn === 'run' && node.callee?.name === 'request') continue;
    if (!['api', 'request', 'fetch', 'sfFetch', 'saveFromServer', 'resource', 'register'].includes(name)) continue;
    if (name === 'register' && file.code.slice(node.callee.start, node.callee.end) !== 'navigator.serviceWorker.register') continue;
    const [arg, opts] = requestArg ? [requestArg] : node.arguments;
    const source = n => file.code.slice(n.start, n.end);
    const expr = source(arg);
    // The request wrappers forward the caller's path and options; their call sites are checked.
    if (file.name === 'signin.js' && scope.fn === 'sfFetch' && name === 'fetch' && expr === 'url') {
      if (opts?.name !== 'init') throw new Error('sfFetch must forward the request method in init');
      continue;
    }
    if (file.name === 'sheetstate.js' && scope.fn === 'forAgent' && name === 'request') {
      if (expr !== 'path' || opts?.name !== 'opts') throw new Error('forAgent must forward the request path and method');
      continue;
    }
    if (file.name === 'sheetstate.js' && scope.fn === 'request' && name === 'api') {
      const method = methodProperty(opts);
      if (expr !== 'path' || method?.argument?.name !== 'opts') throw new Error('session.request must forward the request path and method');
      continue;
    }
    if (file.name === 'core.js' && scope.fn === 'api' && expr === 'path' && ['api', 'fetch'].includes(name)) {
      const spread = name === 'fetch' ? 'fetchOpts' : 'opts';
      const method = methodProperty(opts);
      const binding = nodes.find(e => e.file === file && e.node.type === 'VariableDeclarator' &&
        e.node.init?.name === 'opts' && e.node.id.properties?.some(p => p.type === 'RestElement' && p.argument.name === 'fetchOpts'));
      if (method?.argument?.name !== spread || (name === 'fetch' && (!binding || binding.node.id.properties.some(p => (p.key?.name ?? p.key?.value) === 'method'))))
        throw new Error('api must forward the request method');
      continue;
    }
    // The real href and probe come from dl() in the file browser. idpUrl is Google's external endpoint.
    if (file.name === 'signin.js' && ((scope.fn === 'sfLink' && expr === "el.getAttribute('href')") ||
        (scope.fn === 'sfOpen' && expr === 'probe') || expr === 'idpUrl(method)')) continue;
    if (file.name === 'panels.js' && expr === 'a.path' && source(prop(opts, 'method')) === "a.method || 'POST'") continue; // recommendation actions come from the server

    const resolved = new Map();
    function values(n, seen = new Set()) {
      if (!resolved.has(n)) {
        const choices = [...new Set(resolve(n, seen))];
        if (!choices.length) return [];
        resolved.set(n, choices);
      }
      return resolved.get(n);
    }
    function resolve(n, seen) {
      if (!n) return [unresolved];
      if (seen.has(n)) return []; // Follow the other callers of a recursive helper.
      seen = new Set(seen).add(n);
      const { file: ownerFile, scope: ownerScope } = owners.get(n) ?? { file, scope };
      const source = node => ownerFile.code.slice(node.start, node.end);
      const read = next => values(next, seen);
      if (n.type === 'Literal') return [String(n.value)];
      if (n.type === 'LogicalExpression' && n.operator === '??' && n.right.value === '') return read(n.left);
      if (n.type === 'ConditionalExpression') return [...read(n.consequent), ...read(n.alternate)];
      if (n.type === 'BinaryExpression' && n.operator === '+') return join(read(n.left), read(n.right));
      if (n.type === 'TemplateLiteral') {
        let out = [n.quasis[0].value.cooked];
        n.expressions.forEach((part, i) => {
          if (!out.every(s => s.includes('?'))) out = join(out, read(part)).map(s => s + n.quasis[i + 1].value.cooked);
        });
        return out;
      }
      if (['U.path', 'POOL_UI[kind].path'].includes(source(n))) {
        return pools.properties.flatMap(p => read(prop(p.value, 'path')));
      }
      if (n.type === 'Identifier') {
        if (file.name === 'sheet.js' && n.name === 'kind' && requestArg)
          return argumentsFor('dl', 0, file).flatMap(read);
        for (let at = ownerScope; at; at = at.parent) {
          if (at.values.has(n.name)) {
            const init = at.values.get(n.name);
            return init === param ? [param] : read(init);
          }
          const i = at.params?.findIndex(p => (p.name ?? p.left?.name) === n.name);
          if (i >= 0) {
            const args = argumentsFor(at.fn, i, at.parent?.fn ? ownerFile : undefined, at.definition);
            // The channel cards are rendered with shown.map(card), one per channel kind.
            if (at.fn === 'card' && ownerFile.name === 'channels.js' && n.name === 'kind') {
              return [...args.flatMap(read), 'telegram', 'discord', 'slack'];
            }
            return args.length ? args.flatMap(arg => read(arg ?? at.params[i].right)) : [unresolved];
          }
        }
      }
      if (n.type === 'CallExpression' && n.callee.name === 'encodeURIComponent') return [param];
      if (file.name === 'sheet.js' && n.type === 'CallExpression' && n.callee.name === 'dl') {
        const dl = nodes.find(e => e.file === file && e.node.type === 'ArrowFunctionExpression' && e.scope.fn === 'dl');
        return read(dl.node.body);
      }
      if (source(n) === "existing.slice(existing.indexOf('#'))") return ['#fragment'];
      // Raw identifiers in the page's data model are single route keys. An
      // expression computing a path, including a call on an id, must resolve.
      if (n.type === 'MemberExpression' && !n.computed && ['id', 'agentId', 'profileId', 'date'].includes(n.property.name)) return [param];
      if (['consoleSeenAgent()', 'r.panel', "$('v2BudgetRow').dataset.agent", 'bp.agent', 'bp.panel', "$('editFile').value", "$('faSource').value"].includes(source(n))) return [param];
      return [unresolved];
    }
    function methods(o) {
      if (!o) return ['GET'];
      if (o.type === 'ConditionalExpression') return [...methods(o.consequent), ...methods(o.alternate)];
      if (o.type === 'ObjectExpression') {
        const member = methodProperty(o);
        if (!member) return ['GET'];
        if (member.type !== 'SpreadElement' && !member.computed) return values(member.value);
      }
      if (o.name === 'req' && scope.fn === 'peerSend') return argumentsFor('peerSend', 3, file).flatMap(methods);
      return ['unresolved method ' + source(o)];
    }
    if (file.name === 'templates.js' && scope.fn === 'saveFromServer' && name === 'sfFetch' && expr === 'url') {
      const verbs = methods(opts);
      if (!verbs.length || verbs.some(verb => verb !== 'GET')) throw new Error('saveFromServer must download with GET');
      continue;
    }
    const paths = values(arg);
    if (!paths.length) throw new Error(file.name + ' has no values for ' + expr);
    for (const path of paths) {
      if (/^https:\/\/identitytoolkit\.googleapis\.com\//.test(path)) continue;
      const verbs = givenMethod ? values(givenMethod) : name === 'saveFromServer' ? ['GET'] : methods(opts);
      if (!verbs.length) throw new Error(file.name + ' has no methods for ' + expr);
      for (const method of verbs) {
        requests.push({ method, path: path.split(/[?#]/)[0], at: file.name + ':' + file.code.slice(0, node.start).split('\n').length, expr });
      }
    }
  }
  return requests;
}

export function unregistered(requests, routes) {
  const registered = routes.map(rule => rule.split(' ')).map(([method, url]) => ({ method, parts: url.split('/') }));
  return requests.filter(({ method, path }) => {
    const parts = path.split('/');
    return path.includes(unresolved) || !registered.some(r => r.method === method && (r.parts.length === parts.length || (r.parts.at(-1) === '*' && parts.length >= r.parts.length)) &&
      r.parts.every((p, i) => p === '*' || p === parts[i] || (p.startsWith(':') && !!parts[i])));
  }).map(r => r.at + ' — ' + r.method + ' ' + r.path + ' (' + r.expr + ')');
}
