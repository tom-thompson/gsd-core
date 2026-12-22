'use strict';

/**
 * no-git-spawn.rule.test.cjs
 *
 * RuleTester cases for local/no-git-spawn (ADR-XXXX, Fossil port): a direct git
 * spawn or an execGit() call in src/ or hooks/ is an error, because every
 * version-control call goes through src/vcs.cts. The git commands below are
 * fixture strings the rule must lint, not invocations.
 */

const { test } = require('node:test');
const { RuleTester } = require('eslint');

const rule = require('../eslint-rules/no-git-spawn.cjs');

const tester = new RuleTester({ languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs' } });

const gitSpawn = (fn) => [{ messageId: 'gitSpawn', data: { fn } }];

test('local/no-git-spawn', () => {
  tester.run('no-git-spawn', rule, {
    valid: [
      "spawnSync('fossil', ['status'])",
      "cp.execFileSync('fossil', ['timeline'])",
      "execSync('fossil info')",
      "execSync('gitk')",
      "execSync('echo git status')",
      'spawnSync(cmd, args)',
      'execSync(`${tool} status`)',
      "const execGitLike = 1; spawnSync('github-cli')",
      "vcs.status(cwd)",
    ],
    invalid: [
      { code: "spawnSync('git', ['status'])", errors: gitSpawn('spawnSync') },
      { code: "spawn('git', ['log'])", errors: gitSpawn('spawn') },
      { code: "child_process.execFileSync('git', ['rev-parse', 'HEAD'])", errors: gitSpawn('execFileSync') },
      { code: "execFile('git', ['diff'], cb)", errors: gitSpawn('execFile') },
      { code: "execSync('git status --porcelain')", errors: gitSpawn('execSync') },
      { code: "execSync('git')", errors: gitSpawn('execSync') },
      { code: 'execSync(`git log -1 ${ref}`)', errors: gitSpawn('execSync') },
      { code: "require('child_process').exec('  git fetch', cb)", errors: gitSpawn('exec') },
      { code: "execGit(cwd, ['status'])", errors: [{ messageId: 'execGit' }] },
      { code: "shell.execGit(cwd, ['log'])", errors: [{ messageId: 'execGit' }] },
    ],
  });
});
