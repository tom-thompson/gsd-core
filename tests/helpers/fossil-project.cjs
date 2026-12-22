'use strict';

/**
 * fossil-project — a GSD project inside a real Fossil checkout, the Fossil
 * counterpart of helpers.cjs createTempGitProject (ADR-XXXX).
 *
 * Built on tests/helpers/fossil-repo.cjs: the project root is `fixture.main`,
 * holding `.planning/phases/` and (by default) a committed `.planning/PROJECT.md`.
 * Code under test that spawns fossil must run inside `withFossilEnv(fixture, fn)`
 * (FOSSIL_HOME isolation). Suites gate on skipUnless('fossil').
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  createFossilRepo,
  cleanupFossilRepo,
  writeFile,
  commitAll,
  withFossilEnv,
  fossilOrThrow,
} = require('./fossil-repo.cjs');

const PROJECT_DOC = '# Project\n\nTest project.\n';

/**
 * Create a Fossil-backed GSD project. Returns the fixture with `dir` (the
 * project root, same as `main`) and `initial` (hash of the first check-in).
 */
function createFossilProject({ prefix = 'gsd-fossil-proj-', projectDoc = true } = {}) {
  const fixture = createFossilRepo({ prefix });
  fs.mkdirSync(path.join(fixture.main, '.planning', 'phases'), { recursive: true });
  fixture.dir = fixture.main;
  fixture.initial = projectDoc
    ? commitAll(fixture, 'docs: project', [writeRel(fixture, '.planning/PROJECT.md', PROJECT_DOC)])
    : fossilOrThrow(fixture, ['whatis', 'current']).match(/artifact:\s*([0-9a-f]+)/)[1];
  return fixture;
}

function writeRel(fixture, rel, content) {
  writeFile(fixture, rel, content);
  return rel;
}

/** Write files (`{ rel: content }`) and commit them; returns the new check-in hash. */
function commitFiles(fixture, message, files) {
  const rels = Object.entries(files).map(([rel, content]) => writeRel(fixture, rel, content));
  return commitAll(fixture, message, rels);
}

/** Full hash of the checkout's current check-in. */
function headOf(fixture, checkout = fixture.main) {
  const out = fossilOrThrow(fixture, ['whatis', 'current'], checkout);
  const m = /artifact:\s*([0-9a-f]+)/.exec(out);
  if (!m) throw new Error(`fossil whatis current printed no artifact:\n${out}`);
  return m[1];
}

module.exports = {
  createFossilProject,
  cleanupFossilProject: cleanupFossilRepo,
  commitFiles,
  headOf,
  withFossilEnv,
};
