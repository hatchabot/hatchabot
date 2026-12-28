import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { transformSync } from 'esbuild';
import { parseAst } from 'vite';
import type { Node, ObjectExpression } from '@oxc-project/types';
import { walkRuntime } from './routeBuilders.js';
import { sourceFiles } from './importCycles.js';

export function boundaryFiles(root = '.'): string[] {
  return [
    ...sourceFiles(join(root, 'src')).map(file => relative(root, file)).filter(file => !file.startsWith('src/providers/')),
    ...readdirSync(join(root, 'scripts')).filter(file => /\.(?:sh|mjs)$/.test(file)).map(file => 'scripts/' + file),
  ].sort();
}

function executableSource(source: string, file: string): string {
  if (!file.endsWith('.sh')) return transformSync(source, { loader: 'ts', legalComments: 'none' }).code;
  // A shell comment starts at a word boundary outside quotes. Consume quoted
  // words (including multiline ones) and escaped characters before recognizing #.
  return source.replace(/'(?:[^']*)'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|(?<![^\s;|&()])#[^\n]*/g,
    word => word.startsWith('#') ? '' : word);
}

// Stable schema names, independent of which keys the current seed happens to write.
// Normalize path syntax in both TypeScript and the scripts sent into containers.
function dotted(source: string): string {
  return source.replace(/\?\./g, '.')
    .replace(/\.?\[\s*(['"])([\w-]+)\1\s*\]/g, '.$2')
    .replace(/\b(channels|providers|profiles|entries)\.?\[\s*[\w$.]+\s*\]/g, '$1.*')
    .replace(/(?<=\.)\$\{[^{}\n]+\}/g, '*');
}

const pilotKey = /\b(?:cron\.triggers\.enabled|commands\.ownerAllowFrom|agents\.defaults\.userTimezone|channels\.(?:[\w-]+|\*)\.mediaMaxMb)\b/g;
const schemaPath = /\b(?:(?:c|cfg|config)\.agents\.list|agents\.defaults|plugins\.entries|models\.providers|channels\.(?:telegram|slack|discord|\*)|skills\.entries|browser\.profiles|talk\.agentId|memory\.search|gateway\.(?:controlUi|mode|trustedProxies|roles|auth|bind)|tools\.(?:web\.search|allow|deny)|browser\.(?:enabled|defaultProfile|evaluateEnabled|tabCleanup)|session\.reset|auth\.profiles|mcp\.servers\.hatchabot)(?![\w-])/;
const configArgument = /(?:['"]config['"]\s*,\s*['"](?:get|set|unset)['"]\s*,\s*['"`]|\bopenclaw config (?:get|set|unset)\s+)[a-zA-Z]\w*/;

// Read literal object patches as paths too, including siblings, quoted keys and
// channel selectors. Only descend through object values when extending a path.
function patchPaths(code: string, file: string): string[] {
  if (file.endsWith('.sh') || !/\b(?:commands|cron|agents|channels|talk|models|memory|plugins|tools|skills|browser|session|auth|gateway|mcp)["']?\s*:\s*\{/.test(code)) return [];
  const paths: string[] = [];
  function object(node: ObjectExpression, parent: string) {
    for (const prop of node.properties) {
      if (prop.type === 'SpreadElement') { visit(prop.argument); continue; }
      const key = prop.key.type === 'Literal' ? prop.key.value : !prop.computed && prop.key.type === 'Identifier' ? prop.key.name : '*';
      const path = parent ? parent + '.' + key : String(key);
      paths.push(path);
      if (prop.value.type === 'ObjectExpression') object(prop.value, path);
      else visit(prop.value);
    }
  }
  function visit(node: Node) {
    walkRuntime(node, child => {
      if (child.type !== 'ObjectExpression') return;
      object(child, '');
      return false;
    });
  }
  visit(parseAst(code));
  return paths;
}

// Match the numeric year AND month in a regex used on a release value.
// Optional patch and packaging groups do not change the prefix. The subject
// matters: a date, quarterly report or an unrelated product's version is not
// itself evidence that code interprets an OpenClaw version.
function releaseParsers(source: string, openclawContext: boolean): string[] {
  const hits: string[] = [];
  const numeric = /\\d(?:\+|\{4\})\)?\\\.\(?\\d/;
  for (const match of source.matchAll(/\/(?=\^|\(|\\d)(?:\\.|[^/\\\n])+\/[gimsuy]*/g)) {
    if (!numeric.test(match[0])) continue;
    const before = source.slice(0, match.index).trimEnd();
    const after = source.slice(match.index + match[0].length).trimStart();
    const operand = /^\??\.(?:exec|test)(?:\?\.)?\(\s*(?:String\(\s*)?([\w.]+)/.exec(after)?.[1]
      ?? /([\w.]+)\??\.(?:match|search)(?:\?\.)?\(\s*$/.exec(before)?.[1]
      ?? /\bconst\s+(\w+)\s*=\s*$/.exec(before)?.[1];
    if (!operand) continue;
    const inOpenclawFunction = /^v\d*$/.test(operand) && /openclaw/i.test(before.slice(before.lastIndexOf('function ')));
    if (/\b(?:openclawVersion|openclaw|ocv|OPENCLAW_RELEASE)\b/i.test(operand)
      || (openclawContext && /^(?:version(?:\.out)?|ref|VERSION_TAG)$/.test(operand))
      || (openclawContext && operand === 'VERSION' && match[0].includes('\\d{4}'))
      || inOpenclawFunction
      || (/^v\d*$/.test(operand) && /\b\w+\((?:openclawVersion|\w+\.imageVersion)\)/.test(source))
      || (operand === 'inAgent' && /['"]openclaw['"],\s*['"]--version['"]/.test(after.slice(0, 80)))) {
      hits.push(`${operand} ${match[0]}`);
    }
  }
  for (const m of source.matchAll(/(?:\b(?:[\w.]*openclawVersion|version|v)|\bv\.slice\([^()]*\)\))\??\.split\(\s*['"]\.['"]\s*\)/gi)) {
    if (/openclaw/i.test(m[0]) || openclawContext) hits.push(m[0]);
  }
  return hits;
}

// A release supplied to a boundary question is data. A literal used as a
// comparison threshold, or assigned to a version pin, is local policy. Known
// by its shape: a list of releases saw no minimum of a month not in it yet
// (HB-2127). The year is one OpenClaw can have, so 2000 ms or 2048 MB is none.
const YEAR = String.raw`20(?:2[6-9]|3\d)`;
const minimum = new RegExp([
  String.raw`["'\x60]${YEAR}\.\d+(?:\.\d+)?(?:-[\w.]+)?["'\x60]`,
  String.raw`\[\s*${YEAR}\s*,\s*\d+(?:\s*,\s*\d+)?\s*,?\s*\]`,
  String.raw`\b${YEAR}(?:\.\d+(?:\.\d+)?(?![\w.]))?\b`,
].join('|'), 'g');
function minimumCopies(code: string, shell: boolean): string[] {
  const hits: string[] = [];
  for (const m of code.matchAll(minimum)) {
    const before = code.slice(Math.max(0, m.index - 180), m.index);
    const after = code.slice(m.index + m[0].length, m.index + m[0].length + 200);
    if (shell) {
      const line = before.split('\n').pop()! + m[0] + after.split('\n', 1)[0];
      if (/\bsort -V\b|\[\[?\s.*(?:[<>]| [!=]=? | -[lg][et] )|\b(?:OPENCLAW_VERSION|\w*MIN_VERSION)(?:=|:-)/.test(line)) hits.push(m[0]);
    } else if (/(?:[<>]=?|[!=]==?)\s*$/.test(before) || /^\s*(?:[<>]=?|[!=]==?)/.test(after)
      || /\b(?:versionBehind|openclawAtLeast|atLeast|cmp|compareVersions?)\(\s*(?:[\w.]+\s*,\s*)?(?:parse\(\s*)?$/.test(before)
      || /\b(?:\w*(?:OPENCLAW|MINIMUM|MIN_VERSION)\w*)\s*=\s*$/i.test(before)) hits.push(m[0]);
  }
  return hits;
}

function inspect(source: string, file: string) {
  const code = executableSource(source, file);
  const shell = file.endsWith('.sh');
  const paths = dotted(code) + '\n' + patchPaths(code, file).join('\n');
  const parsers = releaseParsers(code, /openclaw/i.test(file + code));
  if (shell) {
    for (const m of code.matchAll(/\$\{?(?:OPENCLAW(?:_VERSION)?|PIN_VERSION)\}?"?\s*=~\s*[^\n ]+/g)) {
      if (m[0].includes('\\.')) parsers.push(m[0]);
    }
  }
  const copies = [...(paths.match(pilotKey) ?? []), ...minimumCopies(code, shell), ...parsers];
  return { knows: copies.length > 0 || schemaPath.test(paths) || configArgument.test(code), copies };
}

export function knowsOpenClaw(source: string, file = ''): boolean {
  return inspect(source, file).knows;
}

export function executableCopies(source: string, file: string): string[] {
  return inspect(source, file).copies;
}
