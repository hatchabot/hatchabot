import { readFileSync } from 'node:fs';
import type { Node } from '@oxc-project/types';
import { parseAst } from 'vite';
import { expect, it } from 'vitest';
import { walkRuntime } from './helpers/routeBuilders.js';

function root(node: Node): string | undefined {
  if (node.type === 'CallExpression') return root(node.callee);
  if (node.type === 'MemberExpression') return root(node.object);
  return node.type === 'Identifier' ? node.name : undefined;
}

function method(node: Node) {
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') return node.property.name;
}

function freshPass(node: Node) {
  return node.type === 'CallExpression' && root(node.callee) === 'servicePass'
    && !!node.arguments[2] && method(node.arguments[2]) === 'adoption';
}

// Check detached launches and every timer in the three owner-sensitive services.
// A timer that merely resolves an awaited delay runs no service work of its own.
function unguarded(source: string) {
  const ast = parseAst(source, { lang: 'ts' });
  const passes = new Set<string>(), asyncFunctions = new Set<string>();
  const delays = new Set<Node>(), resumedWatches = new Set<Node>();
  walkRuntime(ast, node => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init) {
      if (freshPass(node.init)) passes.add(node.id.name);
      if (node.init.type === 'ArrowFunctionExpression' && node.init.async) asyncFunctions.add(node.id.name);
    }
    if (node.type === 'FunctionDeclaration' && node.id) {
      if (node.async) asyncFunctions.add(node.id.name);
      // Startup restores the existing long-lived first-contact watch by its durable seat and generation.
      if (node.id.name === 'resumeFirstContacts' && node.body) walkRuntime(node.body, op => {
        if (op.type === 'UnaryExpression' && op.operator === 'void' && root(op.argument) === 'claimFirstContact') resumedWatches.add(op);
      });
    }
    if (node.type !== 'NewExpression' || root(node.callee) !== 'Promise') return;
    const executor = node.arguments[0];
    if (executor?.type !== 'ArrowFunctionExpression' || executor.params[0]?.type !== 'Identifier') return;
    const resolve = executor.params[0].name;
    walkRuntime(executor.body, op => {
      if (op.type === 'CallExpression' && root(op.callee) === 'setTimeout'
        && op.arguments[0]?.type === 'Identifier' && op.arguments[0].name === resolve) delays.add(op);
    });
  });
  const problems: string[] = [];
  walkRuntime(ast, node => {
    if (resumedWatches.has(node) || delays.has(node)) return false;
    let detached: Node | undefined;
    if (node.type === 'UnaryExpression' && node.operator === 'void') detached = node.argument;
    if (node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression') {
      const fn = node.expression.callee;
      if (asyncFunctions.has(root(fn) ?? '') || ['then', 'catch', 'finally'].includes(method(fn) ?? '')) detached = node.expression;
    }
    if (detached && root(detached) !== 'ownerJob') problems.push(source.slice(detached.start, detached.end));
    if (node.type !== 'CallExpression') return;
    if (!['setTimeout', 'setInterval'].includes(root(node.callee) ?? '') && method(node.callee) !== 'later') return;
    // A method on the returned timer, such as .unref(), is not another launch.
    if (node.callee.type === 'MemberExpression' && method(node.callee) !== 'later') return;
    const callback = node.arguments[0];
    if (!(callback?.type === 'Identifier' && passes.has(callback.name)) && !(callback && freshPass(callback))) {
      problems.push(source.slice(node.start, node.end));
    }
  });
  return problems;
}

it.each(['usage/usageSampler', 'memory/compaction', 'members/claim'])('%s schedules fresh readers and gives detached work a child reader', service => {
  expect(unguarded(readFileSync('src/orchestrator/' + service + '.ts', 'utf8'))).toEqual([]);
});

it('rejects an added job which publishes with no reader', () => {
  const jobs = ['persist()', 'notify().catch(report)', 'setTimeout(() => notify(), 10)', 'owner.later(close, 5)', 'trackedWork(persist)'];
  const source = 'async function persist() {} persist(); notify().catch(report); setTimeout(() => notify(), 10); owner.later(close, 5); void trackedWork(persist);';
  expect(unguarded(source)).toEqual(jobs);
});
