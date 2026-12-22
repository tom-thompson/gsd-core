/**
 * fossil-requirement.cts — the installer's "is a usable fossil on PATH?" gate
 * (ADR-XXXX Phase 7). GSD manages Fossil projects only, so installing without
 * a fossil binary would leave every workflow broken.
 *
 * Pure by contract: version parsing and comparison take strings, and the one
 * spawn is injectable (`deps.spawn`) so tests feed it canned results. Never
 * throws.
 *
 * Minimum 2.29: the ADR (spike findings, Consequences) pins it, because GSD's
 * merge-base / is-ancestor mapping needs the `fossil merge-base` command that
 * 2.29 ships (`test-find-pivot` is not in release builds), and change
 * detection relies on `--hash` for `changes` and `commit`.
 */

import childProcess from 'node:child_process';

export const MIN_FOSSIL_VERSION = '2.29';
export const FOSSIL_DOWNLOAD_URL = 'https://fossil-scm.org/home/uv/download.html';
/** Set to 1 to skip the gate (CI images that test installer plumbing without fossil). */
export const SKIP_ENV = 'GSD_SKIP_FOSSIL_CHECK';

export interface FossilVersion {
  major: number;
  minor: number;
  patch: number;
  /** The version as printed, e.g. "2.29" or "2.23.1". */
  text: string;
}

/** What the injected spawn returns: the subset of spawnSync's result the gate reads. */
export interface SpawnLike {
  status: number | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  error?: (Error & { code?: string }) | null;
  signal?: string | null;
}

export interface FossilRequirementDeps {
  spawn?: (cmd: string, args: string[]) => SpawnLike;
  env?: Record<string, string | undefined>;
  minVersion?: string;
}

export type FossilRequirementResult =
  | { ok: true; version: FossilVersion | null; skipped: boolean }
  | { ok: false; reason: 'missing' | 'too_old' | 'unparseable' | 'failed'; version: FossilVersion | null; detail: string };

/** Parse "This is fossil version 2.29 [f3c2b9a29e] …" (or a bare "2.29.1"). Null when no version is found. */
export function parseFossilVersion(output: string): FossilVersion | null {
  if (typeof output !== 'string') return null;
  const m = /fossil\s+version\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(output) ?? /^\s*(\d+)\.(\d+)(?:\.(\d+))?\b/.exec(output);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] === undefined ? 0 : Number(m[3]);
  const text = m[3] === undefined ? `${m[1]}.${m[2]}` : `${m[1]}.${m[2]}.${m[3]}`;
  return { major, minor, patch, text };
}

/** Negative when a < b, 0 when equal, positive when a > b (numeric, per component). */
export function compareFossilVersions(a: FossilVersion, b: FossilVersion): number {
  return (a.major - b.major) || (a.minor - b.minor) || (a.patch - b.patch);
}

function text(v: string | Buffer | null | undefined): string {
  if (v === null || v === undefined) return '';
  return typeof v === 'string' ? v : v.toString('utf8');
}

function defaultSpawn(cmd: string, args: string[]): SpawnLike {
  return childProcess.spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Run `fossil version` (bounded) and judge it against the minimum. */
export function checkFossilRequirement(deps: FossilRequirementDeps = {}): FossilRequirementResult {
  const env = deps.env ?? process.env;
  if (env[SKIP_ENV] === '1') return { ok: true, version: null, skipped: true };
  const min = parseFossilVersion(deps.minVersion ?? MIN_FOSSIL_VERSION);
  if (min === null) return { ok: false, reason: 'failed', version: null, detail: `bad minimum version ${deps.minVersion}` };
  let r: SpawnLike;
  try {
    r = (deps.spawn ?? defaultSpawn)('fossil', ['version']);
  } catch (e) {
    return { ok: false, reason: 'failed', version: null, detail: (e as Error).message };
  }
  if (r.error) {
    const missing = r.error.code === 'ENOENT';
    return { ok: false, reason: missing ? 'missing' : 'failed', version: null, detail: missing ? 'fossil was not found on PATH' : r.error.message };
  }
  if (r.status !== 0) {
    const detail = (text(r.stderr) || text(r.stdout)).trim() || (r.signal ? `killed by ${r.signal}` : `exit ${r.status}`);
    return { ok: false, reason: 'failed', version: null, detail: `fossil version failed: ${detail}` };
  }
  const out = text(r.stdout);
  const v = parseFossilVersion(out);
  if (v === null) return { ok: false, reason: 'unparseable', version: null, detail: `could not read a version from: ${out.trim().split(/\r?\n/)[0] ?? ''}` };
  if (compareFossilVersions(v, min) < 0) {
    return { ok: false, reason: 'too_old', version: v, detail: `fossil ${v.text} is older than the required ${min.text}` };
  }
  return { ok: true, version: v, skipped: false };
}

/** The installer's message for a failed check. */
export function formatFossilRequirementError(r: FossilRequirementResult, minVersion: string = MIN_FOSSIL_VERSION): string {
  if (r.ok) return '';
  const lines = [
    `GSD needs Fossil ${minVersion} or newer on PATH: GSD manages Fossil projects only.`,
    `  Problem: ${r.detail}`,
    `  Install or upgrade Fossil: ${FOSSIL_DOWNLOAD_URL}`,
    '  Then check with: fossil version',
  ];
  if (r.reason === 'too_old') lines.push('  Older builds lack `fossil merge-base`, which GSD needs.');
  return lines.join('\n');
}
