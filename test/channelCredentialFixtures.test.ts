import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSync, Visitor, type ESTree } from 'rolldown/utils';
import { expect, it } from 'vitest';
import { credentialPatterns } from '../src/channels/credentialPatterns.js';
import { CREDENTIAL_RULES } from '../src/domain/redact.js';
import { discordConnector } from '../src/channels/discord.js';
import { slackConnector } from '../src/channels/slack.js';

// Search inside prose as well as complete field values. Keep the earlier sweep's
// coverage for long Telegram secrets even with short IDs or a non-AA prefix.
const serviceRedactions = CREDENTIAL_RULES.map(([re]) => re.source).filter(re => /xox|xapp|:AA/.test(re));
const unanchor = (pattern: RegExp) => pattern.source.slice(1, -1);
const shapes = new RegExp([
  ...serviceRedactions,
  ...[credentialPatterns.slackBot, credentialPatterns.slackApp].map(re => String.raw`\b` + unanchor(re)),
  String.raw`(?<![\w-])` + unanchor(credentialPatterns.discordBot),
  String.raw`(?<!\w)(?:bot)?\d+:(?:AA[\w-]{30,}|[\w-]{35,})`,
].join('|'), 'i');

const longId = /^-?\d{7,16}$/;
const telegramAddress = /\btelegram:(?:group:|user:)?-?\d{7,16}\b/i;
function idName(name: string) {
  const key = name.replaceAll('_', '').toLowerCase();
  return key === 'fromuserid' || /^(?:set)?(?:room|group|chat|channeluser)ids?$/.test(key)
    || /^(?:set)?(?:tg|telegram)(?:(?:user|owner|chat|group|room)?ids?)?$/.test(key)
    || /^(?:owner|joiner|guest|kid|user)(?:tg|telegram)$/.test(key);
}

function nodeName(node: ESTree.Node): string {
  if (node.type === 'Identifier') return node.name;
  return node.type === 'Literal' && typeof node.value === 'string' ? node.value : '';
}

/** Scan raw lines and obvious constants without executing fixture code. */
function scanFile(path: string, source: string, pattern = shapes, idPattern = longId): Set<number> {
  const hits = new Set<number>();
  const lines = source.split('\n');
  lines.forEach((line, i) => {
    if (pattern.test(line) || telegramAddress.test(line)) hits.add(i + 1);
    // A data fixture may be JSON, YAML or plain text and have no JS syntax tree.
    for (const m of line.matchAll(/\b([a-zA-Z_]\w*)['"]?\s*[:=]\s*['"]?(-?\d+)\b/g)) {
      if (idName(m[1]!) && idPattern.test(m[2]!)) hits.add(i + 1);
    }
  });
  const extension = /\.[cm]?[jt]sx?$/i.test(path);
  if (!extension && !/^#!.*[\/\s]node(?:\s|$)/.test(lines[0]!)) return hits;

  type Part = string | number | undefined;
  type Constant = Exclude<Part, undefined> | Part[];
  function scope() {
    return { bindings: new Map<string, Constant | undefined>(), idArgs: new Map<string, number[]>() };
  }
  const scopes = [scope()];
  function value(node: ESTree.Node | null | undefined): Constant | undefined {
    if (!node) return;
    switch (node.type) {
      case 'Literal':
        if (typeof node.value === 'string' || typeof node.value === 'number') return node.value;
        break;
      case 'Identifier':
        for (let i = scopes.length - 1; i >= 0; i--) {
          if (scopes[i]!.bindings.has(node.name)) return scopes[i]!.bindings.get(node.name);
        }
        break;
      case 'UnaryExpression': {
        const n = value(node.argument);
        if (node.operator === '-' && typeof n === 'number') return -n;
        break;
      }
      case 'ArrayExpression': {
        const parts: Part[] = [];
        for (const el of node.elements) {
          if (el?.type === 'SpreadElement') {
            const spread = value(el.argument);
            if (Array.isArray(spread)) parts.push(...spread);
            else parts.push(undefined);
          } else {
            const part = value(el);
            parts.push(Array.isArray(part) ? undefined : part);
          }
          if (parts.length > 4096) return;
        }
        return parts;
      }
      case 'BinaryExpression': {
        if (node.operator !== '+') break;
        const left = value(node.left), right = value(node.right);
        if (typeof left === 'number' && typeof right === 'number') return left + right;
        if (left !== undefined && right !== undefined) return String(left) + String(right);
        break;
      }
      case 'TemplateLiteral':
        return node.quasis.map((part, i) => {
          const previous = i ? value(node.expressions[i - 1]) ?? '\n' : '';
          return String(previous) + (part.value.cooked ?? part.value.raw);
        }).join('');
      case 'TSSatisfiesExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSInstantiationExpression':
      case 'TSAsExpression':
      case 'ParenthesizedExpression':
        return value(node.expression);
      case 'CallExpression': {
        const callee = node.callee;
        if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') break;
        const arg = node.arguments[0];
        if (callee.property.name === 'join') {
          const parts = value(callee.object);
          const delimiter = arg ? value(arg) : ',';
          if (Array.isArray(parts) && delimiter !== undefined) return parts.map(el => el ?? '\n').join(String(delimiter));
        }
        if (callee.property.name === 'repeat' && arg?.type === 'Literal' && typeof arg.value === 'number') {
          const unit = value(callee.object), count = arg.value;
          if (typeof unit === 'string' && Number.isInteger(count) && count >= 0 && unit.length * count <= 4096) return unit.repeat(count);
        }
      }
    }
  }

  function report(node: ESTree.Node) {
    hits.add(source.slice(0, node.start).split('\n').length);
  }
  function checkId(node: ESTree.Node | null | undefined) {
    if (!node) return;
    const v = value(node);
    if ((Array.isArray(v) ? v : [v]).some(part => part !== undefined && idPattern.test(String(part)))) report(node);
  }
  function check(node: ESTree.Node) {
    const text = value(node);
    if (typeof text === 'string' && (pattern.test(text) || telegramAddress.test(text))) report(node);
  }
  function rememberParameters(name: string, params: ESTree.Node[]) {
    const indices = params.flatMap((p, i) => idName(nodeName(p.type === 'AssignmentPattern' ? p.left : p)) ? [i] : []);
    scopes.at(-1)!.idArgs.set(name, indices);
  }
  const parsed = parseSync(path, source, extension ? {} : { lang: 'js' });
  if (parsed.errors.length) throw new Error('Could not parse ' + path);
  new Visitor({
    BlockStatement() { scopes.push(scope()); },
    'BlockStatement:exit'() { scopes.pop(); },
    FunctionDeclaration(fn) { if (fn.id) rememberParameters(fn.id.name, fn.params); },
    VariableDeclaration(declaration) {
      for (const decl of declaration.declarations) {
        if (decl.id.type !== 'Identifier') continue;
        const name = decl.id.name;
        if (idName(name)) checkId(decl.init);
        if (decl.init?.type === 'ArrowFunctionExpression' || decl.init?.type === 'FunctionExpression') {
          rememberParameters(name, decl.init.params);
        }
        const text = declaration.kind === 'const' ? value(decl.init) : undefined;
        scopes.at(-1)!.bindings.set(name, typeof text === 'string' && text.length > 4096 ? undefined : text);
      }
    },
    ObjectExpression(obj) {
      const fields = obj.properties.filter(p => p.type === 'Property');
      if (fields.some(p => nodeName(p.key) === 'channel' && value(p.value) === 'telegram')) {
        for (const p of fields) if (nodeName(p.key) === 'to') checkId(p.value);
      }
    },
    Property(prop) {
      const name = nodeName(prop.key);
      if (idName(name)) checkId(prop.value);
      // The Bot API nests an unqualified id inside chat/from objects.
      if (['chat', 'from'].includes(name) && prop.value.type === 'ObjectExpression') {
        for (const field of prop.value.properties) {
          if (field.type === 'Property' && nodeName(field.key) === 'id') checkId(field.value);
        }
      }
      if (name === 'id' && /^-100\d{6,}$/.test(String(value(prop.value)))) checkId(prop.value);
    },
    AssignmentExpression(node) {
      const key = node.left.type === 'MemberExpression' ? node.left.property : node.left;
      if (idName(nodeName(key))) checkId(node.right);
    },
    CallExpression(node) {
      check(node);
      const callee = node.callee;
      const name = nodeName(callee.type === 'MemberExpression' ? callee.property : callee);
      if (idName(name)) checkId(node.arguments[0]);
      if (name === 'setAccountTelegram') checkId(node.arguments[1]);
      if (name === 'bindMembershipChannelUser') checkId(node.arguments[2]);
      if (callee.type === 'Identifier') {
        const indices = scopes.findLast(s => s.idArgs.has(name))?.idArgs.get(name);
        for (const i of indices ?? []) checkId(node.arguments[i]);
      }
    },
    Literal: check, BinaryExpression: check, TemplateLiteral: check,
  }).visit(parsed.program);
  return hits;
}

it('recognises joined, concatenated and interpolated pieces using a synthetic marker', () => {
  const source = [
    "const p = 'made-up-', pieces = [p, 'aaa']",
    "[p, 'aaa'].join('')",
    "p + 'a'.repeat(3)",
    "`around ${p}${'aaa'} here`",
    "['made', 'up', 'aaa'].join('-')",
    "pieces.join('')",
    "p + 'short'",
    "const head = [p] as const",
    "[...head, 'aaa'].join('')",
    "const named = [p, 'aaa'] satisfies string[]",
    "(named!).join('')",
  ].join(';\n');
  expect([...scanFile('sample.ts', source, /made-up-a{3}/)]).toEqual([2, 3, 4, 5, 6, 9, 11]);
});

it('includes the published connector fields and the service redaction alternatives in the scanner', () => {
  for (const field of [...slackConnector().fields, ...discordConnector().fields]) {
    expect(shapes.source).toContain(unanchor(field.pattern));
  }
  expect(serviceRedactions).toHaveLength(3);
  for (const re of serviceRedactions) expect(shapes.source).toContain(re);

  // Preserve the scanner's alternatives, classes and lengths. Change only the service
  // markers and separators so even a successful scan never materializes a credential.
  const standIns = new RegExp(shapes.source.replaceAll('xox', 'demo').replaceAll('xapp', 'sample')
    .replace('}:AA', '}~AA').replace('d+:', 'd+~').replaceAll('\\.', '!'), shapes.flags);
  const source = [
    "const redactedBot = 'demob-' + 'a'.repeat(10)",
    "const redactedApp = 'sample-1-' + 'a'.repeat(10)",
    "const connectorApp = 'sample-' + 'a'.repeat(20)",
    "const discord = ['a'.repeat(20), 'b'.repeat(4), 'c'.repeat(20)].join('!')",
    "const telegram = '12~' + 'a'.repeat(35)",
    "const short = 'demob-' + 'a'.repeat(9)",
  ].join(';\n');
  expect([...scanFile('sample.js', source, standIns)]).toEqual([1, 2, 3, 4, 5]);
  expect([...scanFile('node-fixture', '#!/usr/bin/env node\n' + source, standIns)]).toEqual([2, 3, 4, 5, 6]);
});

it('scans an extensionless shell script that invokes node as text', () => {
  expect([...scanFile('shell-fixture', '#!/bin/sh\nnode "$@"\necho made-up-aaa', /made-up-a{3}/)]).toEqual([3]);
});

it.each([
  ['broken.js', 'const ='],
  ['broken.ts', 'const ='],
  ['node-fixture', '#!/usr/bin/env node\nconst ='],
])('names %s when parsing fails', (path, source) => {
  expect(() => scanFile(path, source)).toThrow(path);
});

it('checks literal and assembled IDs only where the key or argument names a Telegram ID', () => {
  const source = [
    "const OWNER_TG = 'sample-id'",
    "const parts = ['sample', 'id']",
    "const config = { chat_id: parts.join('-'), count: 'sample-id' }",
    "const show = (agent, roomId) => roomId",
    "show('agent', parts.join('-'))",
    "const update = { chat: { id: 'sample-id' } }",
    "const timestamp = 'sample-id'",
    "const count = { count: 'sample-id' }",
    "setTelegramUserId('sample-id')",
    "const destination = { channel: 'telegram', to: parts.join('-') }",
    "const sender = { fromUserId: parts.join('-') }",
    "store.bindMembershipChannelUser('agent', 'member', parts.join('-'))",
    "store.bindMembershipChannelUser('sample-id', 'sample-id', 'ok')",
  ].join(';\n');
  expect([...scanFile('sample.ts', source, shapes, /^sample-id$/)]).toEqual([1, 3, 5, 6, 9, 10, 11, 12]);
  expect(longId.source).toBe(String.raw`^-?\d{7,16}$`);
  expect([...scanFile('sample.json', '{"chat_id":"12345","count":12345}\n{"timestamp":12345}', shapes, /^12345$/)]).toEqual([1]);
});

it('test and UI fixtures contain no channel credential shapes or long Telegram IDs in ID fields', () => {
  const hits: string[] = [];
  for (const root of ['test', 'scripts/ui']) {
    for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const path = join(file.parentPath, file.name);
      const text = readFileSync(path, 'utf8');
      const lines = scanFile(path, text);
      for (const line of lines) hits.push(`${path}:${line}`);
    }
  }
  // Report only locations, even if a real credential slipped in.
  expect(hits.sort()).toEqual([]);
});
