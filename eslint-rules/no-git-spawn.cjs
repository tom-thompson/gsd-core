'use strict';

/**
 * no-git-spawn (ADR-XXXX, Fossil port)
 *
 * GSD manages Fossil projects only. Every version-control call goes through
 * src/vcs.cts, which owns the fossil argv and output. This rule fails on a
 * direct git spawn in src/**\/*.cts and hooks/**\/*.js:
 *
 * - `spawnSync('git', ...)`, `spawn('git', ...)`, `execFileSync('git', ...)`,
 *   `execFile('git', ...)`, also when called as a member (`cp.spawnSync(...)`).
 * - `execSync('git ...')` / `exec('git ...')`: a string or template literal
 *   whose command is `git`.
 * - `execGit(...)`, the retired git spawn helper, as a call or a member call.
 *
 * A computed command (a variable) is not flagged: the rule reads literals only.
 */

const FILE_FNS = new Set(['spawnSync', 'spawn', 'execFileSync', 'execFile']);
const SHELL_FNS = new Set(['execSync', 'exec']);

/** The called name of an Identifier or non-computed MemberExpression callee, else null. */
function calleeName(callee) {
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    return callee.property.name;
  }
  return null;
}

/** The literal text of a string Literal or an expression-free template literal, else null. */
function literalText(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.quasis.length > 0) return node.quasis[0].value.cooked;
  return null;
}

/** True when a shell command string runs git: `git` alone or `git` then whitespace. */
function isGitShellCommand(text) {
  return /^\s*git(\s|$)/.test(text);
}

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow spawning git directly; GSD manages Fossil projects through src/vcs.cts' },
    schema: [],
    messages: {
      gitSpawn: 'Direct git spawn ({{fn}}): GSD manages Fossil projects only. Use the src/vcs.cts seam.',
      execGit: 'execGit() is retired: GSD manages Fossil projects only. Use the src/vcs.cts seam.',
    },
  },

  create(context) {
    return {
      CallExpression(node) {
        const fn = calleeName(node.callee);
        if (!fn) return;
        if (fn === 'execGit') {
          context.report({ node, messageId: 'execGit' });
          return;
        }
        const first = literalText(node.arguments[0]);
        if (first === null) return;
        if (FILE_FNS.has(fn) && first === 'git') {
          context.report({ node, messageId: 'gitSpawn', data: { fn } });
        } else if (SHELL_FNS.has(fn) && isGitShellCommand(first)) {
          context.report({ node, messageId: 'gitSpawn', data: { fn } });
        }
      },
    };
  },
};

module.exports = rule;
