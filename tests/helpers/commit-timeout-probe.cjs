'use strict';

/**
 * #5231: runs a gsd-tools command in this process with `fossil commit` (execFossil) forced to time
 * out, and reports the `timeout` option execFossil was handed, so the resolved commit bound is
 * observable without parsing prose. The fault is a `t.mock.method` on the projection module (vcs.cjs
 * reads `execFossil` off it at call time), undone after the call. Every other fossil call runs for real.
 */

const { runGsdTools } = require('../helpers.cjs');
const projection = require('../../gsd-core/bin/lib/shell-command-projection.cjs');

/**
 * @param {import('node:test').TestContext} t
 * @param {string[]} args gsd-tools argv
 * @param {string} cwd
 * @param {{stderr?: string, timeoutShape?: 'posix'|'windows'}} [opts] timeoutShape: SIGTERM+ETIMEDOUT (posix) or ETIMEDOUT only (windows, #3050).
 * @returns {{success: boolean, output: string, error?: string, timeout: number|null|undefined}} runGsdTools' result plus the timeout; null when `fossil commit` was never reached.
 */
function runWithTimedOutCommit(t, args, cwd, { stderr = '', timeoutShape = 'posix' } = {}) {
  // GSD_TEST_CLI_MODE=process runs the CLI in a child, which the in-process execFossil swap cannot reach.
  if (process.env.GSD_TEST_CLI_MODE === 'process') throw new Error('runWithTimedOutCommit needs the in-process CLI: unset GSD_TEST_CLI_MODE=process');
  const real = projection.execFossil;
  let timeout = null;
  const mock = t.mock.method(projection, 'execFossil', (fossilArgs, opts) => {
    if (fossilArgs[0] !== 'commit') return real(fossilArgs, opts);
    timeout = opts && opts.timeout;
    const e = new Error('spawnSync fossil ETIMEDOUT');
    e.code = 'ETIMEDOUT';
    return { exitCode: 1, stdout: '', stderr, signal: timeoutShape === 'posix' ? 'SIGTERM' : null, error: e, timedOut: true };
  });
  const result = runGsdTools(args, cwd);
  mock.mock.restore(); // a throw above leaves the mock to the test context, which undoes it at test end
  return { ...result, timeout };
}

module.exports = { runWithTimedOutCommit };
