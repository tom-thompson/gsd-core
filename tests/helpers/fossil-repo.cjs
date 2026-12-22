'use strict';

/**
 * fossil-repo — real Fossil repositories for tests (ADR-XXXX).
 *
 * Layout under one mkdtemp root: repo.fossil, home/ (FOSSIL_HOME), main/ (checkout).
 * FOSSIL_HOME isolation keeps fixture checkouts out of the developer's global
 * `fossil all` list; code under test that spawns fossil in-process runs inside
 * withFossilEnv(fixture, fn). The user is gsd-test (admin and FOSSIL_USER), so
 * commits never depend on the machine's login name.
 *
 * Suites gate on skipUnless('fossil') from tests/helpers/bash-probe.cjs, the one
 * owner of host-tool skips. Fixture failures throw (git-fixture's throwIfFailed).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runFossil } = require('./process-seam.cjs');
const { throwIfFailed } = require('./git-fixture.cjs');

/** Building a repository is several spawns, each Defender-scanned on Windows; same class as GIT_FIXTURE_TIMEOUT_MS. */
const FOSSIL_FIXTURE_TIMEOUT_MS = 60000;

const FIXTURE_USER = 'gsd-test';

function fossilEnv(fixture) {
  return { ...process.env, FOSSIL_HOME: fixture.home, FOSSIL_USER: FIXTURE_USER };
}

/** Run fossil in `cwd` with the fixture's env; throws on a non-zero exit. Returns trimmed stdout. */
function fossilOrThrow(fixture, args, cwd = fixture.main) {
  const result = runFossil(args, { cwd, env: fossilEnv(fixture), timeoutMs: FOSSIL_FIXTURE_TIMEOUT_MS });
  throwIfFailed(result, `fossil ${args.join(' ')}`);
  return result.stdout.trim();
}

/** Same as fossilOrThrow but returns the seam result instead of throwing. */
function fossilResult(fixture, args, cwd = fixture.main) {
  return runFossil(args, { cwd, env: fossilEnv(fixture), timeoutMs: FOSSIL_FIXTURE_TIMEOUT_MS });
}

/**
 * Create a repository, open it in `<root>/main`, and (unless `commit: false`)
 * make one initial check-in on trunk holding README.md.
 */
function createFossilRepo({ prefix = 'gsd-fossil-', commit = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const fixture = {
    root,
    repository: path.join(root, 'repo.fossil'),
    home: path.join(root, 'home'),
    main: path.join(root, 'main'),
    user: FIXTURE_USER,
  };
  fs.mkdirSync(fixture.home);
  fs.mkdirSync(fixture.main);
  fossilOrThrow(fixture, ['init', '--admin-user', FIXTURE_USER, fixture.repository], root);
  fossilOrThrow(fixture, ['open', fixture.repository, '--nosync'], fixture.main);
  if (commit) {
    writeFile(fixture, 'README.md', '# fixture\n');
    commitAll(fixture, 'initial check-in', ['README.md']);
  }
  return fixture;
}

/** Write a file relative to a checkout (default: main), creating parent dirs. */
function writeFile(fixture, rel, content, checkout = fixture.main) {
  const abs = path.join(checkout, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

/** Add and commit the named files; returns the new check-in hash. */
function commitAll(fixture, message, files, { checkout = fixture.main, branch, user } = {}) {
  fossilOrThrow(fixture, ['add', '--', ...files], checkout);
  // --hash: mtime+size misses a same-length rewrite within one second (see src/vcs.cts).
  const args = ['commit', '-m', message, '--no-warnings', '--nosync', '--hash'];
  if (branch) args.push('--branch', branch);
  if (user) args.push('--user-override', user);
  args.push('--', ...files);
  const out = fossilOrThrow(fixture, args, checkout);
  const m = /New_Version:\s*([0-9a-f]+)/i.exec(out);
  if (!m) throw new Error(`fossil commit printed no New_Version:\n${out}`);
  return m[1];
}

/** Open a second checkout of the fixture's repository in `<root>/<name>`, optionally at a version. */
function openCheckout(fixture, name, version) {
  const dir = path.join(fixture.root, name);
  fs.mkdirSync(dir, { recursive: true });
  const args = ['open', fixture.repository];
  if (version) args.push(version);
  args.push('--nosync');
  fossilOrThrow(fixture, args, dir);
  return dir;
}

/** Add a repository user (no password prompt: the password is given). */
function addUser(fixture, login, caps = 'ei') {
  fossilOrThrow(fixture, ['user', 'new', login, login, 'x'], fixture.main);
  fossilOrThrow(fixture, ['user', 'capabilities', login, caps], fixture.main);
}

/**
 * Run `fn` with process.env carrying the fixture's FOSSIL_HOME and FOSSIL_USER,
 * for code under test that spawns fossil with the inherited env. Restores the
 * previous values afterwards, even if `fn` throws. Synchronous `fn` only.
 */
function withFossilEnv(fixture, fn) {
  const saved = { FOSSIL_HOME: process.env.FOSSIL_HOME, FOSSIL_USER: process.env.FOSSIL_USER };
  process.env.FOSSIL_HOME = fixture.home;
  process.env.FOSSIL_USER = FIXTURE_USER;
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Remove a fixture. Closes nothing: the checkouts' records live only in the fixture's own FOSSIL_HOME. */
function cleanupFossilRepo(fixture) {
  if (fixture && fixture.root) fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

module.exports = {
  createFossilRepo,
  cleanupFossilRepo,
  writeFile,
  commitAll,
  openCheckout,
  addUser,
  fossilOrThrow,
  fossilResult,
  withFossilEnv,
  FIXTURE_USER,
  FOSSIL_FIXTURE_TIMEOUT_MS,
};
