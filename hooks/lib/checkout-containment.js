'use strict';
// hooks/lib/checkout-containment.js — the containment check shared by the
// write guards (gsd-worktree-path-guard.js, gsd-windsurf-pre-write.js): does an
// absolute write target stay inside the Fossil checkout the tool runs in?
// Answered with NO process started: the nearest checkout database (`_FOSSIL_`
// / `.fslckout`) above a path is its checkout root, and an executor checkout
// holds `.gsd-checkout.json` naming the main one (readers owned by src/vcs.cts,
// built to gsd-core/bin/lib/vcs.cjs, #3582). No spawn means no probe timeout;
// the one "cannot tell" case is the library being absent ('unknown').
//
// allow: no enclosing checkout; (executorOnly) no marker; no existing ancestor;
//        target outside every checkout (#1342); same checkout.
// block: a checkout database file or its SQLite journal (the `.git/` analog),
//        or a DIFFERENT checkout than the active one (#260).

const fs = require('fs');
const path = require('path');

const CHECKOUT_DB_FILE_RE = /^(\.fslckout|_FOSSIL_)(-journal|-wal|-shm)?$/i;

let vcsModule;
/** gsd-core/bin/lib/vcs.cjs, or null when the build artifact is absent. Cached per process. */
function loadVcs() {
  if (vcsModule !== undefined) return vcsModule;
  try {
    vcsModule = require(path.join(__dirname, '..', '..', 'gsd-core', 'bin', 'lib', 'vcs.cjs'));
  } catch {
    vcsModule = null;
  }
  return vcsModule;
}

// Walk up from `start` to the nearest existing DIRECTORY. Null at the root.
function nearestExistingDir(start) {
  let dir = start;
  let prev;
  do {
    prev = dir;
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* keep walking */ }
    dir = path.dirname(dir);
  } while (dir !== prev);
  return null;
}

// Two checkout roots are the same when their real paths match (case-folded on
// Windows, where the filesystem is case-insensitive and the payload's casing
// is whatever the model typed). A realpath failure falls back to the lexical path.
function sameRoot(a, b, platform = process.platform) {
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  const fold = platform === 'win32' ? (s) => s.toLowerCase() : (s) => s;
  return fold(real(a)) === fold(real(b));
}

/**
 * @param {object} args
 * @param {string} args.activeDir   - the directory the tool runs in (payload cwd)
 * @param {string} args.filePath    - the ABSOLUTE write target
 * @param {boolean} [args.executorOnly] - enforce only inside a GSD executor checkout (marker present)
 * @param {object} [args.vcs]       - injected vcs module (tests); default loads vcs.cjs
 * @returns {{verdict: 'allow', why: string} |
 *           {verdict: 'block', why: 'checkout-db'|'different-checkout', activeRoot: string, fileRoot: string|null, filePath: string} |
 *           {verdict: 'unknown', why: 'vcs-unavailable'}}
 */
function checkContainment({ activeDir, filePath, executorOnly = false, vcs = loadVcs() }) {
  if (!vcs) return { verdict: 'unknown', why: 'vcs-unavailable' };
  const activeRoot = vcs.findCheckoutRoot(activeDir);
  if (activeRoot === null) return { verdict: 'allow', why: 'no-checkout' };
  if (executorOnly) {
    const marker = vcs.readCheckoutMarker(activeRoot);
    if (marker === null || sameRoot(marker.main, activeRoot)) return { verdict: 'allow', why: 'not-executor-checkout' };
  }

  const target = path.resolve(filePath);
  if (CHECKOUT_DB_FILE_RE.test(path.basename(target))) {
    return { verdict: 'block', why: 'checkout-db', activeRoot, fileRoot: null, filePath: target };
  }

  let start;
  try {
    start = fs.statSync(target).isDirectory() ? target : path.dirname(target);
  } catch {
    start = path.dirname(target);
  }
  const checkDir = nearestExistingDir(start);
  if (checkDir === null) return { verdict: 'allow', why: 'no-existing-ancestor' };

  const fileRoot = vcs.findCheckoutRoot(checkDir);
  if (fileRoot === null) return { verdict: 'allow', why: 'outside-checkouts' };
  if (sameRoot(fileRoot, activeRoot)) return { verdict: 'allow', why: 'same-checkout' };
  return { verdict: 'block', why: 'different-checkout', activeRoot, fileRoot, filePath: target };
}

// ─── Checkout-pinned executor dispatch (the isolation guards) ────────────────
// An isolated executor runs in a checkout GSD made (`gsd_run checkout create`),
// named by the dispatch prompt's `<checkout path="…">` block (execute-phase.md
// step 3) or a host's working-directory field. The guards allow the dispatch
// only when that directory is an executor checkout whose `.gsd-checkout.json`
// names THIS project's main checkout. All reads are filesystem-only.

const CHECKOUT_PIN_RE = /<checkout\b[^>]*?\bpath="([^"]*)"[^>]*>/g;

/**
 * The checkout a dispatch is pinned to. `fields` are host working-directory
 * values (non-strings ignored); `texts` are prompt texts scanned for the block.
 * @returns {{status: 'absent'} | {status: 'ambiguous', paths: string[]} | {status: 'pinned', path: string}}
 */
function extractCheckoutPin(fields = [], texts = []) {
  const found = new Set();
  for (const f of fields) if (typeof f === 'string' && f.length > 0) found.add(f);
  for (const t of texts) {
    if (typeof t !== 'string') continue;
    for (const m of t.matchAll(CHECKOUT_PIN_RE)) found.add(m[1]);
  }
  const paths = [...found];
  if (paths.length === 0) return { status: 'absent' };
  // Several spellings of ONE directory are still one pin.
  const distinct = paths.filter((p, i) => paths.findIndex((q) => samePinnedPath(p, q)) === i);
  return distinct.length === 1 ? { status: 'pinned', path: paths[0] } : { status: 'ambiguous', paths };
}

// An MSYS/Git Bash drive path (`/c/Users/…`) reads as a native one on Windows.
function normalizePinnedPath(p, platform = process.platform) {
  if (platform === 'win32') {
    const m = /^\/([A-Za-z])(\/.*)?$/.exec(p);
    if (m) return `${m[1].toUpperCase()}:${m[2] || '/'}`;
  }
  return p;
}

function samePinnedPath(a, b) {
  const na = normalizePinnedPath(a);
  const nb = normalizePinnedPath(b);
  if (!path.isAbsolute(na) || !path.isAbsolute(nb)) return na === nb;
  return sameRoot(na, nb);
}

/** The main checkout of the project at `projectDir`, or null when no checkout encloses it. */
function projectMainCheckout(projectDir, vcs) {
  const layout = vcs.checkoutLayout(projectDir);
  return layout ? layout.repoRoot : null;
}

/**
 * Is `pinnedPath` an executor checkout of the project at `projectDir`?
 * Failure codes: project-not-checkout, pin-relative, pin-missing, pin-unreadable
 * (a stat error other than absence: cannot determine), pin-not-checkout,
 * pin-is-main, marker-missing, marker-invalid, marker-foreign.
 * @returns {{ok: true, checkoutRoot: string, main: string} | {ok: false, code: string, main: string|null, checkoutRoot?: string, markerMain?: string, error?: string}}
 */
function verifyCheckoutPin({ pinnedPath, projectDir, vcs, platform = process.platform }) {
  const main = projectMainCheckout(projectDir, vcs);
  if (main === null) return { ok: false, code: 'project-not-checkout', main: null };
  const p = normalizePinnedPath(pinnedPath, platform);
  if (!path.isAbsolute(p)) return { ok: false, code: 'pin-relative', main };
  let isDir;
  try {
    isDir = fs.statSync(p).isDirectory();
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { ok: false, code: 'pin-missing', main };
    return { ok: false, code: 'pin-unreadable', main, error: String((err && err.code) || err) };
  }
  if (!isDir) return { ok: false, code: 'pin-missing', main };
  const checkoutRoot = vcs.findCheckoutRoot(p);
  if (checkoutRoot === null) return { ok: false, code: 'pin-not-checkout', main };
  if (sameRoot(checkoutRoot, main, platform)) return { ok: false, code: 'pin-is-main', main, checkoutRoot };
  const marker = vcs.readCheckoutMarker(checkoutRoot);
  if (marker === null) {
    const present = fs.existsSync(path.join(checkoutRoot, vcs.CHECKOUT_MARKER || '.gsd-checkout.json'));
    return { ok: false, code: present ? 'marker-invalid' : 'marker-missing', main, checkoutRoot };
  }
  if (!sameRoot(marker.main, main, platform)) {
    return { ok: false, code: 'marker-foreign', main, checkoutRoot, markerMain: marker.main };
  }
  return { ok: true, checkoutRoot, main };
}

/**
 * The whole check for one dispatch: extract the pin, then verify it. A project
 * in no checkout is reported before a missing pin (it is the more basic fault).
 * @returns {{ok: true, checkoutRoot: string, main: string} | {ok: false, code: string, pinnedPath?: string, paths?: string[], main?: string|null}}
 */
function evaluateCheckoutPin({ fields = [], texts = [], projectDir, vcs, platform = process.platform }) {
  const main = projectMainCheckout(projectDir, vcs);
  if (main === null) return { ok: false, code: 'project-not-checkout', main: null };
  const pin = extractCheckoutPin(fields, texts);
  if (pin.status === 'absent') return { ok: false, code: 'pin-absent', main };
  if (pin.status === 'ambiguous') return { ok: false, code: 'pin-ambiguous', paths: pin.paths, main };
  return { pinnedPath: pin.path, ...verifyCheckoutPin({ pinnedPath: pin.path, projectDir, vcs, platform }) };
}

module.exports = {
  checkContainment, nearestExistingDir, sameRoot, CHECKOUT_DB_FILE_RE,
  extractCheckoutPin, verifyCheckoutPin, evaluateCheckoutPin, normalizePinnedPath, projectMainCheckout,
};
