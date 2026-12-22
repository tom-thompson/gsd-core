/**
 * planning-store-wiki.cts — planning docs in the Fossil wiki (ADR-XXXX §3, Phase 7b).
 *
 * The wiki is the source of truth; `.planning/` is a write-through MIRROR so readers of `.planning/<path>` keep working:
 *  - `planning pull` fills the mirror, recording page version ids in `.planning/.wiki-index.json` (local);
 *  - `planning push` writes changed files to pages; a page whose id differs from the recorded one is
 *    refused (`stale_page`), never overwritten — `wiki commit` does no parent check of its own;
 *  - `planning push --check` (gates) fails when mirror and wiki differ;
 *  - `planning import` uploads an existing `.planning/` tree once and turns the store on;
 *  - `planning attach --branch|--tag` writes the `branch/<name>` / `tag/<name>` pages;
 *  - `GSD/Index` (table of contents) is regenerated on every push that changed a page.
 * Mode (resolveStoreMode): config `planning.store` ("wiki" | "files") wins; with no key the store is on
 * when the mirror index exists, else off. New Fossil projects set "wiki"; others stay "files" until import.
 * Every fossil call goes through vcs.cts. Never throws.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as vcs from './vcs.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #4941 planning-workspace.cts is an `export =` module, which only `import x = require` can name
import planningWorkspace = require('./planning-workspace.cjs');
import type { Clock } from './clock.cjs';
import type { ProjectContext } from './project-context.cjs';
import type { VcsDeps, VcsResult } from './vcs.cjs';
import {
  classifyPlanningPath, pageNameFor, relPathForPage, normalizePlanningRel, walkFiles,
  INDEX_PAGE, PAGE_PREFIX,
  type PlanningStore, type PlanningStoreMode, type PlanningWriteOptions,
} from './planning-store.cjs';

// ─── Wiki store ───────────────────────────────────────────────────────────────

function okv<T>(value: T): VcsResult<T> {
  return { ok: true, value };
}

function refuse<T>(reason: string): VcsResult<T> {
  return { ok: false, reason, indeterminate: false };
}

/** Prefix of every stale-write refusal reason. */
export const STALE_PAGE = 'stale_page';

export class WikiPlanningStore implements PlanningStore {
  readonly mode: PlanningStoreMode = 'wiki';
  /** `cwd`: any directory inside a checkout of the repository. */
  constructor(readonly cwd: string, readonly deps: VcsDeps = {}) {}

  private page(rel: string): VcsResult<string> {
    const name = pageNameFor(rel);
    return name === null ? refuse(`not a wiki planning path: ${rel}`) : okv(name);
  }

  read(rel: string): VcsResult<string | null> {
    const p = this.page(rel);
    return p.ok ? vcs.wikiExport(this.cwd, p.value, this.deps) : p;
  }

  artifactId(rel: string): VcsResult<string | null> {
    const p = this.page(rel);
    return p.ok ? vcs.wikiArtifactId(this.cwd, p.value, this.deps) : p;
  }

  exists(rel: string): VcsResult<boolean> {
    const r = this.read(rel);
    return r.ok ? okv(r.value !== null) : r;
  }

  write(rel: string, content: string, opts: PlanningWriteOptions = {}): VcsResult<string> {
    const p = this.page(rel);
    if (!p.ok) return p;
    const cur = vcs.wikiArtifactId(this.cwd, p.value, this.deps);
    if (!cur.ok) return cur;
    if (opts.expectedArtifactId !== undefined && opts.expectedArtifactId !== cur.value) {
      return refuse(`${STALE_PAGE}: ${p.value} is at ${cur.value ?? '(none)'}, expected ${opts.expectedArtifactId ?? '(none)'}; run planning pull`);
    }
    return vcs.wikiWrite(this.cwd, p.value, content, { exists: cur.value !== null }, this.deps);
  }

  remove(rel: string, opts: PlanningWriteOptions = {}): VcsResult<void> {
    const w = this.write(rel, '', opts);
    return w.ok ? okv(undefined) : w;
  }

  list(): VcsResult<string[]> {
    const r = vcs.wikiList(this.cwd, {}, this.deps);
    if (!r.ok) return r;
    const rels = r.value.map(relPathForPage).filter((x): x is string => x !== null);
    return okv(rels.sort());
  }
}

// ─── Mirror index ─────────────────────────────────────────────────────────────

export const MIRROR_INDEX = '.wiki-index.json';
/**
 * ignore-glob entry added when the store is activated: the whole mirror is local.
 * A bare directory name ignores everything under it, and carries no wildcard:
 * fossil's Windows C runtime expands an unquoted '.planning/*' argument into
 * the matching file names when .planning/ has files (usage error).
 */
export const MIRROR_IGNORE_GLOB = '.planning';

export interface MirrorEntry {
  /** Page version id at the last pull/push. */
  artifactId: string;
  /** sha256 of the normalized content at that time (detects local edits). */
  hash: string;
}

export interface MirrorIndex {
  version: 1;
  pages: Record<string, MirrorEntry>;
}

export function contentHash(text: string): string {
  return crypto.createHash('sha256').update(vcs.normalizeWikiContent(text)).digest('hex');
}

export function readMirrorIndex(planningRoot: string): MirrorIndex | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(planningRoot, MIRROR_INDEX), 'utf8')) as MirrorIndex;
    if (parsed && typeof parsed === 'object' && parsed.pages && typeof parsed.pages === 'object') return { version: 1, pages: parsed.pages };
  } catch { /* absent or unreadable: no index */ }
  return null;
}

function writeMirrorIndex(planningRoot: string, index: MirrorIndex): void {
  fs.mkdirSync(planningRoot, { recursive: true });
  const file = path.join(planningRoot, MIRROR_INDEX);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`);
  renameWithRetry(tmp, file);
}

// Windows: a reader or antivirus scanner can briefly hold the target (DEFECT.WINDOWS-FS-OPS).
const RENAME_RETRY_ERRNOS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_MAX_ATTEMPTS = 5;

function renameWithRetry(tmp: string, target: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, target);
      return;
    } catch (err: unknown) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (RENAME_RETRY_ERRNOS.has(code) && attempt < RENAME_MAX_ATTEMPTS - 1) {
        const until = Date.now() + 25 * 2 ** attempt; // synchronous path: bounded busy-wait, 375ms total
        while (Date.now() < until) { /* wait */ }
        continue;
      }
      throw err;
    }
  }
}

// ─── Mode ─────────────────────────────────────────────────────────────────────

function readConfig(planningRoot: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(planningRoot, 'config.json'), 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

/** The configured `planning.store`, or null when unset/invalid. */
export function configuredStoreMode(planningRoot: string): PlanningStoreMode | null {
  const cfg = readConfig(planningRoot);
  const planning = cfg && cfg['planning'];
  const v = planning && typeof planning === 'object' ? (planning as Record<string, unknown>)['store'] : undefined;
  return v === 'wiki' || v === 'files' ? v : null;
}

/** Which store a project uses. Wiki needs a Fossil checkout; outside one the answer is always `files`. */
export function resolveStoreMode(projectRoot: string): PlanningStoreMode {
  if (vcs.findCheckoutRoot(projectRoot) === null) return 'files';
  const planningRoot = path.join(projectRoot, '.planning');
  const configured = configuredStoreMode(planningRoot);
  if (configured !== null) return configured;
  return fs.existsSync(path.join(planningRoot, MIRROR_INDEX)) ? 'wiki' : 'files';
}

/** Set `planning.store` in `.planning/config.json`, keeping every other key. */
export function setConfiguredStoreMode(planningRoot: string, mode: PlanningStoreMode): void {
  const cfg = readConfig(planningRoot) ?? {};
  const planning = cfg['planning'] && typeof cfg['planning'] === 'object' ? (cfg['planning'] as Record<string, unknown>) : {};
  planning['store'] = mode;
  cfg['planning'] = planning;
  fs.mkdirSync(planningRoot, { recursive: true });
  fs.writeFileSync(path.join(planningRoot, 'config.json'), `${JSON.stringify(cfg, null, 2)}\n`);
}

/** Keep the mirror out of `fossil status` (local ignore-glob). A versioned ignore-glob refuses; reported, not fatal. */
export function activateMirror(projectRoot: string, deps: VcsDeps = {}): VcsResult<void> {
  return vcs.ignoreLocal(projectRoot, MIRROR_IGNORE_GLOB, deps);
}

// ─── Mirror operations ────────────────────────────────────────────────────────

export interface MirrorContext {
  /** Directory holding `.planning` (inside a Fossil checkout). */
  projectRoot: string;
  /** The mirror directory (default `<projectRoot>/.planning`). */
  planningRoot?: string;
  deps?: VcsDeps;
}

interface Resolved {
  projectRoot: string;
  planningRoot: string;
  store: WikiPlanningStore;
  deps: VcsDeps;
}

function resolve(ctx: MirrorContext): Resolved {
  const planningRoot = ctx.planningRoot ?? path.join(ctx.projectRoot, '.planning');
  const deps = ctx.deps ?? {};
  return { projectRoot: ctx.projectRoot, planningRoot, store: new WikiPlanningStore(ctx.projectRoot, deps), deps };
}

function mirrorAbs(planningRoot: string, rel: string): string {
  return path.join(planningRoot, ...rel.split('/'));
}

function readMirror(planningRoot: string, rel: string): string | null {
  try { return fs.readFileSync(mirrorAbs(planningRoot, rel), 'utf8'); } catch { return null; }
}

/** Wiki-classified files in the mirror. */
export function mirrorFiles(planningRoot: string): string[] {
  return walkFiles(planningRoot).filter(rel => classifyPlanningPath(rel) === 'wiki');
}

export interface PullResult {
  ok: boolean;
  pulled: string[];
  unchanged: string[];
  /** Local edits not yet pushed whose page also moved: left alone, needs a decision. */
  conflicts: string[];
  /** Local edits not yet pushed, page unchanged: left alone (push them). */
  local_changes: string[];
  removed: string[];
  errors: string[];
  indeterminate?: boolean;
}

/** Fill the mirror from the wiki. Never overwrites a local edit that was not pushed. */
export function pull(ctx: MirrorContext): PullResult {
  const { planningRoot, store } = resolve(ctx);
  const out: PullResult = { ok: true, pulled: [], unchanged: [], conflicts: [], local_changes: [], removed: [], errors: [] };
  const listed = store.list();
  if (!listed.ok) return { ...out, ok: false, errors: [listed.reason], indeterminate: listed.indeterminate };
  const index = readMirrorIndex(planningRoot) ?? { version: 1 as const, pages: {} };
  const remote = new Set(listed.value);
  for (const rel of listed.value) {
    const text = store.read(rel);
    const id = store.artifactId(rel);
    if (!text.ok || !id.ok || text.value === null || id.value === null) {
      out.errors.push(`${rel}: ${!text.ok ? text.reason : !id.ok ? id.reason : 'vanished during pull'}`);
      continue;
    }
    const local = readMirror(planningRoot, rel);
    const entry = index.pages[rel];
    const remoteHash = contentHash(text.value);
    if (local !== null && contentHash(local) === remoteHash) {
      index.pages[rel] = { artifactId: id.value, hash: remoteHash };
      out.unchanged.push(rel);
      continue;
    }
    const localEdited = local !== null && (entry === undefined || contentHash(local) !== entry.hash);
    if (localEdited) {
      if (entry !== undefined && entry.artifactId === id.value) out.local_changes.push(rel);
      else out.conflicts.push(rel);
      continue;
    }
    try {
      const abs = mirrorAbs(planningRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text.value);
      index.pages[rel] = { artifactId: id.value, hash: remoteHash };
      out.pulled.push(rel);
    } catch (e) {
      out.errors.push(`${rel}: ${(e as Error).message}`);
    }
  }
  // Pages deleted in the wiki since the last pull: drop the mirror copy if it was not edited.
  for (const [rel, entry] of Object.entries(index.pages)) {
    if (remote.has(rel)) continue;
    const local = readMirror(planningRoot, rel);
    if (local === null || contentHash(local) === entry.hash) {
      try { fs.rmSync(mirrorAbs(planningRoot, rel), { force: true }); } catch { /* best effort */ }
      delete index.pages[rel];
      out.removed.push(rel);
    } else {
      out.conflicts.push(rel);
    }
  }
  try { writeMirrorIndex(planningRoot, index); } catch (e) { out.errors.push(`index: ${(e as Error).message}`); }
  out.ok = out.errors.length === 0 && out.conflicts.length === 0;
  return out;
}

export interface PushResult {
  ok: boolean;
  check: boolean;
  pushed: string[];
  removed: string[];
  unchanged: string[];
  /** Refused: the page moved since this mirror last saw it. */
  stale: string[];
  /** --check only: paths where mirror and wiki differ. */
  drift: string[];
  errors: string[];
  index_regenerated?: boolean;
  indeterminate?: boolean;
}

export interface PushOptions {
  /** Report drift and write nothing. */
  check?: boolean;
  /** Only these `.planning/`-relative paths (default: every mirror file and every indexed page). */
  paths?: string[];
  /** Regenerate GSD/Index when a page changed (default true). */
  regenerateIndex?: boolean;
  /** Test seam: the clock withPlanningLock waits on. */
  lockClock?: Clock;
}

/**
 * The ProjectContext withPlanningLock needs: only projectRoot (→ `.planning/.lock`)
 * is read, so a mirror push does not pay for resolveProjectContext's checkout probe.
 */
function lockContext(projectRoot: string, planningRoot: string): ProjectContext {
  return {
    projectRoot, planningRoot, worktreeRoot: projectRoot, repoRoot: projectRoot, isLinkedWorktree: false,
    provenance: { source: 'explicit', layout: 'filesystem', reason: 'planning-store-wiki push', degraded: false, warnings: [] },
  };
}

/**
 * Write changed mirror files to the wiki, refusing stale pages; or, with `check`, only report drift.
 *
 * A writing push holds the planning lock (`.planning/.lock`, withPlanningLock) across
 * index read → page write → artifact-id compare → index update, so two writers in one
 * checkout (two hook runs, a hook and `planning push`) serialize instead of both
 * passing the compare against the same recorded id and losing one index entry. The
 * artifact-id compare still refuses a page another checkout moved (`stale_page`).
 */
export function push(ctx: MirrorContext, opts: PushOptions = {}): PushResult {
  if (opts.check === true) return pushLocked(ctx, opts);
  const { planningRoot, projectRoot } = resolve(ctx);
  try {
    return planningWorkspace.withPlanningLock(lockContext(projectRoot, planningRoot), () => pushLocked(ctx, opts), opts.lockClock);
  } catch (e) {
    return {
      ok: false, check: false, pushed: [], removed: [], unchanged: [], stale: [], drift: [],
      errors: [`planning_lock: ${(e as Error).message}`],
    };
  }
}

function pushLocked(ctx: MirrorContext, opts: PushOptions): PushResult {
  const { planningRoot, store, projectRoot, deps } = resolve(ctx);
  const check = opts.check === true;
  const out: PushResult = { ok: true, check, pushed: [], removed: [], unchanged: [], stale: [], drift: [], errors: [] };
  const index = readMirrorIndex(planningRoot) ?? { version: 1 as const, pages: {} };
  let candidates: string[];
  if (opts.paths) {
    candidates = opts.paths.map(normalizePlanningRel).filter((p): p is string => p !== null && classifyPlanningPath(p) === 'wiki');
  } else {
    const set = new Set([...mirrorFiles(planningRoot), ...Object.keys(index.pages)]);
    if (check) {
      const listed = store.list();
      if (!listed.ok) return { ...out, ok: false, errors: [listed.reason], indeterminate: listed.indeterminate };
      for (const rel of listed.value) set.add(rel);
    }
    candidates = [...set].sort();
  }
  for (const rel of candidates) {
    const local = readMirror(planningRoot, rel);
    const entry = index.pages[rel];
    const remote = store.read(rel);
    if (!remote.ok) {
      out.errors.push(`${rel}: ${remote.reason}`);
      if (remote.indeterminate) out.indeterminate = true;
      continue;
    }
    const same = (local === null && remote.value === null)
      || (local !== null && remote.value !== null && contentHash(local) === contentHash(remote.value));
    if (same) {
      out.unchanged.push(rel);
      if (!check && local !== null) {
        const id = store.artifactId(rel);
        if (id.ok && id.value !== null) index.pages[rel] = { artifactId: id.value, hash: contentHash(local) };
      }
      continue;
    }
    if (check) { out.drift.push(rel); continue; }
    if (local === null && entry === undefined) { out.unchanged.push(rel); continue; }
    // Local edits only: a local file unchanged since the last sync is not pushed over a newer page.
    const expected = entry === undefined ? null : entry.artifactId;
    const content = local ?? '';
    const w = store.write(rel, content, { expectedArtifactId: expected });
    if (!w.ok) {
      if (w.reason.startsWith(STALE_PAGE)) out.stale.push(rel);
      else { out.errors.push(`${rel}: ${w.reason}`); if (w.indeterminate) out.indeterminate = true; }
      continue;
    }
    if (local === null) { delete index.pages[rel]; out.removed.push(rel); }
    else { index.pages[rel] = { artifactId: w.value, hash: contentHash(local) }; out.pushed.push(rel); }
  }
  if (!check) {
    try { writeMirrorIndex(planningRoot, index); } catch (e) { out.errors.push(`index: ${(e as Error).message}`); }
    if (opts.regenerateIndex !== false && (out.pushed.length > 0 || out.removed.length > 0)) {
      const r = regenerateIndexPage(projectRoot, deps);
      out.index_regenerated = r.ok;
      if (!r.ok) out.errors.push(`${INDEX_PAGE}: ${r.reason}`);
    }
  }
  out.ok = out.errors.length === 0 && out.stale.length === 0 && out.drift.length === 0;
  return out;
}

export interface ImportResult {
  ok: boolean;
  created: string[];
  updated: string[];
  unchanged: string[];
  /** Page already exists with different text (pass force to overwrite). */
  conflicts: string[];
  errors: string[];
  ignore_glob: string;
}

/** One-time upload of an existing `.planning/` tree; turns the store on (config + index + ignore-glob). */
export function importTree(ctx: MirrorContext, opts: { force?: boolean } = {}): ImportResult {
  const { planningRoot, store, projectRoot, deps } = resolve(ctx);
  const out: ImportResult = { ok: true, created: [], updated: [], unchanged: [], conflicts: [], errors: [], ignore_glob: 'unchanged' };
  const index = readMirrorIndex(planningRoot) ?? { version: 1 as const, pages: {} };
  for (const rel of mirrorFiles(planningRoot)) {
    const local = readMirror(planningRoot, rel);
    if (local === null || vcs.normalizeWikiContent(local) === '') continue;
    const remote = store.read(rel);
    if (!remote.ok) { out.errors.push(`${rel}: ${remote.reason}`); continue; }
    if (remote.value !== null && contentHash(remote.value) === contentHash(local)) {
      const id = store.artifactId(rel);
      if (id.ok && id.value !== null) index.pages[rel] = { artifactId: id.value, hash: contentHash(local) };
      out.unchanged.push(rel);
      continue;
    }
    if (remote.value !== null && opts.force !== true) { out.conflicts.push(rel); continue; }
    const w = store.write(rel, local);
    if (!w.ok) { out.errors.push(`${rel}: ${w.reason}`); continue; }
    index.pages[rel] = { artifactId: w.value, hash: contentHash(local) };
    (remote.value === null ? out.created : out.updated).push(rel);
  }
  try {
    writeMirrorIndex(planningRoot, index);
    setConfiguredStoreMode(planningRoot, 'wiki');
  } catch (e) { out.errors.push(`activate: ${(e as Error).message}`); }
  const ig = activateMirror(projectRoot, deps);
  out.ignore_glob = ig.ok ? MIRROR_IGNORE_GLOB : `not set: ${ig.reason}`;
  const idx = regenerateIndexPage(projectRoot, deps);
  if (!idx.ok) out.errors.push(`${INDEX_PAGE}: ${idx.reason}`);
  out.ok = out.errors.length === 0 && out.conflicts.length === 0;
  return out;
}

export interface StatusResult {
  ok: boolean;
  mode: PlanningStoreMode;
  configured: PlanningStoreMode | null;
  index_present: boolean;
  in_sync: number;
  /** Edited in the mirror since the last sync. */
  modified: string[];
  /** In the mirror, never pushed. */
  local_only: string[];
  /** Page moved since the last pull. */
  remote_changed: string[];
  /** Page exists, not in the mirror. */
  remote_only: string[];
  errors: string[];
}

export function status(ctx: MirrorContext): StatusResult {
  const { planningRoot, store, projectRoot } = resolve(ctx);
  const index = readMirrorIndex(planningRoot);
  const out: StatusResult = {
    ok: true, mode: resolveStoreMode(projectRoot), configured: configuredStoreMode(planningRoot), index_present: index !== null,
    in_sync: 0, modified: [], local_only: [], remote_changed: [], remote_only: [], errors: [],
  };
  const pages = index?.pages ?? {};
  const listed = store.list();
  if (!listed.ok) return { ...out, ok: false, errors: [listed.reason] };
  const remote = new Set(listed.value);
  const local = new Set(mirrorFiles(planningRoot));
  for (const rel of [...new Set([...remote, ...local])].sort()) {
    const entry = pages[rel];
    if (!remote.has(rel)) { out.local_only.push(rel); continue; }
    if (!local.has(rel)) { out.remote_only.push(rel); continue; }
    const id = store.artifactId(rel);
    if (!id.ok) { out.errors.push(`${rel}: ${id.reason}`); continue; }
    const text = readMirror(planningRoot, rel) ?? '';
    const edited = entry === undefined || contentHash(text) !== entry.hash;
    const moved = entry === undefined || entry.artifactId !== id.value;
    if (moved) out.remote_changed.push(rel);
    if (edited) out.modified.push(rel);
    if (!moved && !edited) out.in_sync += 1;
  }
  out.ok = out.errors.length === 0;
  return out;
}

// ─── Generated pages ──────────────────────────────────────────────────────────

function wikiLink(page: string, label = page): string {
  return `[${label}](/wiki?name=${encodeURIComponent(page)})`;
}

/** `GSD/Index`: every GSD page, grouped by top-level directory. */
export function buildIndexPage(pages: string[]): string {
  const rels = pages.map(relPathForPage).filter((r): r is string => r !== null).sort();
  const groups = new Map<string, string[]>();
  for (const rel of rels) {
    const top = rel.includes('/') ? rel.split('/')[0] : '';
    groups.set(top, [...(groups.get(top) ?? []), rel]);
  }
  const lines = ['# GSD planning index', '', '_Generated by `gsd-tools planning push`. Do not edit: changes are overwritten._', ''];
  for (const [top, list] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`## ${top === '' ? 'Project' : top}`, '');
    for (const rel of list) {
      const page = pageNameFor(rel) as string;
      lines.push(`- ${wikiLink(page, rel.replace(/\.md$/i, ''))}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function regenerateIndexPage(cwd: string, deps: VcsDeps = {}): VcsResult<string> {
  const listed = vcs.wikiList(cwd, {}, deps);
  if (!listed.ok) return listed;
  const text = buildIndexPage(listed.value.filter(p => p.startsWith(PAGE_PREFIX)));
  const cur = vcs.wikiExport(cwd, INDEX_PAGE, deps);
  if (cur.ok && cur.value !== null && cur.value === vcs.normalizeWikiContent(text)) {
    const id = vcs.wikiArtifactId(cwd, INDEX_PAGE, deps);
    if (id.ok && id.value !== null) return okv(id.value);
  }
  return vcs.wikiWrite(cwd, INDEX_PAGE, text, cur.ok ? { exists: cur.value !== null } : {}, deps);
}

/** The plan id in an executor branch name: `gsd/03-01` → `03-01` (also `gsd/03.1-02`). */
export function planIdFromBranch(branch: string): string | null {
  const m = /^gsd\/(?:.*\/)?(\d+(?:\.\d+)*-\d+)$/.exec(branch);
  return m ? m[1] : null;
}

export interface AttachResult {
  ok: boolean;
  page?: string;
  artifactId?: string;
  links: string[];
  reason?: string;
}

/** Pages an attached page links to: a plan's PLAN/SUMMARY + its phase VERIFICATION, or everything naming a tag. */
export function attachedLinks(gsdPages: string[], target: { branch?: string; tag?: string }): string[] {
  const rels = gsdPages.map(relPathForPage).filter((r): r is string => r !== null);
  if (target.branch !== undefined) {
    const plan = planIdFromBranch(target.branch);
    if (plan === null) return [];
    const phase = plan.slice(0, plan.lastIndexOf('-'));
    const want = [`${plan}-PLAN.md`, `${plan}-SUMMARY.md`, `${phase}-VERIFICATION.md`];
    const planDirs = new Set(rels.filter(r => r.endsWith(`/${plan}-PLAN.md`)).map(r => r.slice(0, r.lastIndexOf('/'))));
    return rels.filter(r => {
      const dir = r.includes('/') ? r.slice(0, r.lastIndexOf('/')) : '';
      const base = r.slice(r.lastIndexOf('/') + 1);
      if (!want.includes(base)) return false;
      return base.endsWith('-VERIFICATION.md') ? planDirs.has(dir) || planDirs.size === 0 : true;
    }).map(r => pageNameFor(r) as string);
  }
  if (target.tag !== undefined) {
    const tagLower = target.tag.toLowerCase();
    const named = rels.filter(r => r.toLowerCase().includes(tagLower));
    const always = rels.filter(r => r === 'MILESTONES.md' || r === 'ROADMAP.md');
    return [...new Set([...named, ...always])].map(r => pageNameFor(r) as string);
  }
  return [];
}

/** Write the generated `branch/<name>` or `tag/<name>` page. Fossil shows it on that branch's / tag's page. */
export function attach(ctx: MirrorContext, target: { branch?: string; tag?: string }): AttachResult {
  const { projectRoot, deps } = resolve(ctx);
  const kind = target.branch !== undefined ? 'branch' : target.tag !== undefined ? 'tag' : null;
  const name = target.branch ?? target.tag;
  if (kind === null || !name || !vcs.isValidTagName(name)) return { ok: false, links: [], reason: 'usage: planning attach --branch <name> | --tag <name>' };
  const listed = vcs.wikiList(projectRoot, {}, deps);
  if (!listed.ok) return { ok: false, links: [], reason: listed.reason };
  const links = attachedLinks(listed.value.filter(p => p.startsWith(PAGE_PREFIX)), target);
  const lines = [`# ${kind === 'branch' ? 'Branch' : 'Tag'} ${name}`, '', '_Generated by `gsd-tools planning attach`. The linked GSD pages are the source of truth._', ''];
  if (kind === 'branch') {
    const plan = planIdFromBranch(name);
    lines.push(plan ? `Executor branch for plan **${plan}**.` : 'Not a GSD executor branch (`gsd/<phase>-<plan>`).', '');
  } else {
    lines.push(`Milestone tag **${name}**.`, '');
    const summary = links.find(p => /SUMMARY|MILESTONE-AUDIT/i.test(p) && p.toLowerCase().includes(name.toLowerCase()));
    if (summary) {
      const text = vcs.wikiExport(projectRoot, summary, deps);
      if (text.ok && text.value) lines.push('## Summary', '', text.value.trim(), '');
    }
  }
  lines.push('## Planning pages', '');
  if (links.length === 0) lines.push('_No matching GSD pages yet._');
  for (const p of links) lines.push(`- ${wikiLink(p, p.slice(PAGE_PREFIX.length))}`);
  lines.push('', `See also ${wikiLink(INDEX_PAGE)}.`);
  const page = `${kind}/${name}`;
  const w = vcs.wikiWrite(projectRoot, page, lines.join('\n'), {}, deps);
  if (!w.ok) return { ok: false, page, links, reason: w.reason };
  return { ok: true, page, artifactId: w.value, links };
}

// ─── CLI (`gsd-tools planning pull|push|import|status|attach`) ────────────────

export const WIKI_SUBCOMMANDS: readonly string[] = Object.freeze(['pull', 'push', 'import', 'status', 'attach']);

interface CliCtx { projectRoot: string; planningRoot?: string }

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--')) return args[i + 1];
  const eq = args.find(a => a.startsWith(`--${name}=`));
  return eq === undefined ? undefined : eq.slice(name.length + 3);
}

function flagValues(args: string[], name: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === `--${name}` && i + 1 < args.length) out.push(args[i + 1]);
    else if (a.startsWith(`--${name}=`)) out.push(a.slice(name.length + 3));
  });
  return out;
}

/**
 * Run one subcommand and return its JSON payload. `ok: false` with
 * `reason: 'store_files'` when the project does not use the wiki store
 * (pull/push are then no-ops that succeed: `skipped: true`).
 */
export function runPlanningWikiCommand(ctx: CliCtx, sub: string, args: string[], deps: VcsDeps = {}): Record<string, unknown> & { ok: boolean } {
  const mctx: MirrorContext = { projectRoot: ctx.projectRoot, deps };
  if (ctx.planningRoot) mctx.planningRoot = ctx.planningRoot;
  if (vcs.findCheckoutRoot(ctx.projectRoot) === null) {
    return sub === 'status'
      ? { ok: true, mode: 'files', reason: 'not_a_checkout' }
      : { ok: sub === 'pull' || sub === 'push', skipped: true, reason: 'not_a_checkout' };
  }
  const mode = resolveStoreMode(ctx.projectRoot);
  switch (sub) {
    case 'pull': {
      if (mode !== 'wiki' && configuredStoreMode(mctx.planningRoot ?? path.join(ctx.projectRoot, '.planning')) === 'files') {
        return { ok: true, skipped: true, reason: 'store_files' };
      }
      const r = pull(mctx);
      if (mode !== 'wiki' && r.pulled.length === 0 && r.unchanged.length === 0) {
        // Nothing in the wiki and the store was not on: leave no index behind.
        try { fs.rmSync(path.join(mctx.planningRoot ?? path.join(ctx.projectRoot, '.planning'), MIRROR_INDEX), { force: true }); } catch { /* ignore */ }
        return { ok: true, skipped: true, reason: 'store_files' };
      }
      const ig = activateMirror(ctx.projectRoot, deps);
      return { ...r, ignore_glob: ig.ok ? MIRROR_IGNORE_GLOB : `not set: ${ig.reason}` };
    }
    case 'push': {
      if (mode !== 'wiki') return { ok: true, skipped: true, reason: 'store_files' };
      const paths = flagValues(args, 'path');
      const opts: PushOptions = { check: args.includes('--check') };
      if (paths.length > 0) opts.paths = paths;
      return { ...push(mctx, opts) };
    }
    case 'import':
      return { ...importTree(mctx, { force: args.includes('--force') }) };
    case 'status':
      return { ...status(mctx) };
    case 'attach': {
      const branch = flagValue(args, 'branch');
      const tag = flagValue(args, 'tag');
      if ((branch === undefined) === (tag === undefined)) return { ok: false, reason: 'usage', detail: 'planning attach --branch <name> | --tag <name>' };
      if (mode !== 'wiki') return { ok: true, skipped: true, reason: 'store_files' };
      const t: { branch?: string; tag?: string } = {};
      if (branch !== undefined) t.branch = branch;
      if (tag !== undefined) t.tag = tag;
      return { ...attach(mctx, t) };
    }
    default:
      return { ok: false, reason: 'usage', detail: `unknown subcommand ${sub}; available: ${WIKI_SUBCOMMANDS.join(', ')}` };
  }
}

/** Hook entry: push one `.planning/` file (absolute path) after a Write/Edit. */
export function pushFile(absFile: string, deps: VcsDeps = {}): Record<string, unknown> & { ok: boolean } {
  const norm = path.resolve(absFile);
  const parts = norm.split(path.sep);
  const at = parts.lastIndexOf('.planning');
  if (at < 0) return { ok: true, skipped: true, reason: 'not_planning' };
  const projectRoot = parts.slice(0, at).join(path.sep) || path.sep;
  const rel = parts.slice(at + 1).join('/');
  if (classifyPlanningPath(rel) !== 'wiki') return { ok: true, skipped: true, reason: 'local_path', path: rel };
  if (resolveStoreMode(projectRoot) !== 'wiki') return { ok: true, skipped: true, reason: 'store_files' };
  return { ...push({ projectRoot, deps }, { paths: [rel] }), path: rel };
}

/** Hook entry: pull at session start. */
export function pullProject(projectRoot: string, deps: VcsDeps = {}): Record<string, unknown> & { ok: boolean } {
  if (resolveStoreMode(projectRoot) !== 'wiki') return { ok: true, skipped: true, reason: 'store_files' };
  return { ...pull({ projectRoot, deps }) };
}
