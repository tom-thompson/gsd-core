/**
 * planning-store.cts — the PlanningStore seam (ADR-XXXX §3, Phase 7b).
 *
 * Planning documents are addressed by their path under `.planning/` (forward
 * slashes, e.g. `phases/03-auth/03-01-PLAN.md`). The `files` store is the `.planning/`
 * tree itself; the `wiki` store (planning-store-wiki.cts) is the Fossil wiki, page `GSD/<path without .md>`.
 *
 * Not everything under `.planning/` moves to the wiki. classifyPlanningPath is
 * the ONE place that decides: markdown planning artifacts go to the wiki;
 * machine-local state (locks, the milestone claim, the active-workstream
 * pointer, sessions), config.json and generated caches (graphs, intel) stay
 * local, untracked files.
 *
 * Contract: never throws; every operation returns a VcsResult.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { VcsResult } from './vcs.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

export type PlanningStoreMode = 'wiki' | 'files';

export interface PlanningWriteOptions {
  /**
   * The version id the caller last saw (recorded at pull). When given and the
   * page's current id differs, the write is refused with reason `stale_page`.
   * `null` means "I saw no page": refused when one now exists.
   */
  expectedArtifactId?: string | null;
}

export interface PlanningStore {
  readonly mode: PlanningStoreMode;
  /** The document's text, or null when it does not exist. */
  read(rel: string): VcsResult<string | null>;
  /** Write a document; returns its new version id ('' for the files store). */
  write(rel: string, content: string, opts?: PlanningWriteOptions): VcsResult<string>;
  /** Every stored document path (wiki-classified paths only for the wiki store). */
  list(): VcsResult<string[]>;
  exists(rel: string): VcsResult<boolean>;
  remove(rel: string, opts?: PlanningWriteOptions): VcsResult<void>;
  /** Current version id, or null when the document does not exist ('' when the store has no versions). */
  artifactId(rel: string): VcsResult<string | null>;
}

// ─── Classification and page names ───────────────────────────────────────────

/** Top-level `.planning/` directories holding machine-local state or generated caches. */
export const LOCAL_PLANNING_DIRS: readonly string[] = Object.freeze([
  'graphs', 'intel', 'sessions', 'locks', 'cache', 'tmp', 'autopause', 'checkouts', 'worktrees', 'metrics',
]);

/** Root page of the GSD hierarchy, and the generated table of contents. */
export const PAGE_PREFIX = 'GSD/';
export const INDEX_PAGE = 'GSD/Index';

export type PlanningPathClass = 'wiki' | 'local';

/** Normalize a `.planning/`-relative path to forward slashes; null when it escapes the tree or is empty. */
export function normalizePlanningRel(rel: string): string | null {
  if (typeof rel !== 'string') return null;
  const p = rel.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\.planning\//, '');
  if (p === '' || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return null;
  const parts = p.split('/');
  if (parts.some(s => s === '' || s === '.' || s === '..')) return null;
  return parts.join('/');
}

/**
 * Where a `.planning/` path lives when the wiki store is active. `wiki`: a
 * markdown planning artifact (PROJECT, ROADMAP, REQUIREMENTS, STATE, phase
 * CONTEXT/RESEARCH/PLAN/SUMMARY/VERIFICATION, milestone archives, todos,
 * threads, ...). `local`: everything else — config.json, non-markdown files,
 * dot-files and dot-directories (the wiki index, the milestone claim, the
 * active-workstream pointer), lock files, and the caches in LOCAL_PLANNING_DIRS
 * at the top level or inside a workstream.
 */
export function classifyPlanningPath(rel: string): PlanningPathClass {
  const p = normalizePlanningRel(rel);
  if (p === null) return 'local';
  const parts = p.split('/');
  const base = parts[parts.length - 1];
  if (!/\.md$/i.test(base)) return 'local';
  if (parts.some(s => s.startsWith('.'))) return 'local';
  if (/\.lock(\.md)?$/i.test(base) || /(^|[-_.])lock\.md$/i.test(base)) return 'local';
  const dirs = parts.slice(0, -1).map(s => s.toLowerCase());
  if (dirs.length > 0 && LOCAL_PLANNING_DIRS.includes(dirs[0])) return 'local';
  // Workstream-scoped caches: workstreams/<name>/<cache>/...
  if (dirs[0] === 'workstreams' && dirs.length > 2 && LOCAL_PLANNING_DIRS.includes(dirs[2])) return 'local';
  // Page names are case-preserving; one reserved name is the generated index.
  if (`${PAGE_PREFIX}${p.replace(/\.md$/i, '')}` === INDEX_PAGE) return 'local';
  return 'wiki';
}

/** `phases/03-auth/03-01-PLAN.md` → `GSD/phases/03-auth/03-01-PLAN`; null for a local path. */
export function pageNameFor(rel: string): string | null {
  const p = normalizePlanningRel(rel);
  if (p === null || classifyPlanningPath(p) !== 'wiki') return null;
  return `${PAGE_PREFIX}${p.replace(/\.md$/i, '')}`;
}

/** Inverse of pageNameFor; null for a page outside the GSD hierarchy or the generated index. */
export function relPathForPage(page: string): string | null {
  if (typeof page !== 'string' || !page.startsWith(PAGE_PREFIX) || page === INDEX_PAGE) return null;
  const rel = normalizePlanningRel(`${page.slice(PAGE_PREFIX.length)}.md`);
  return rel !== null && classifyPlanningPath(rel) === 'wiki' ? rel : null;
}

// ─── Files store ──────────────────────────────────────────────────────────────

function okv<T>(value: T): VcsResult<T> {
  return { ok: true, value };
}

function ioFail<T>(what: string, e: unknown): VcsResult<T> {
  return { ok: false, reason: `${what}: ${(e as Error).message}`, indeterminate: false };
}

/** Walk a directory and return every file path relative to it (forward slashes). */
export function walkFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) visit(path.join(dir, e.name), rel);
      else if (e.isFile()) out.push(rel);
    }
  };
  visit(root, '');
  return out.sort();
}

/** The `.planning/` tree as a store (the default, and what every module reads through the mirror). */
export class FilePlanningStore implements PlanningStore {
  readonly mode: PlanningStoreMode = 'files';
  constructor(readonly planningRoot: string) {}

  private abs(rel: string): string | null {
    const p = normalizePlanningRel(rel);
    return p === null ? null : path.join(this.planningRoot, ...p.split('/'));
  }

  read(rel: string): VcsResult<string | null> {
    const abs = this.abs(rel);
    if (abs === null) return { ok: false, reason: `invalid planning path: ${rel}`, indeterminate: false };
    try { return okv(fs.readFileSync(abs, 'utf8')); } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? okv(null) : ioFail(`read ${rel}`, e);
    }
  }

  write(rel: string, content: string): VcsResult<string> {
    const abs = this.abs(rel);
    if (abs === null) return { ok: false, reason: `invalid planning path: ${rel}`, indeterminate: false };
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
      return okv('');
    } catch (e) { return ioFail(`write ${rel}`, e); }
  }

  list(): VcsResult<string[]> {
    return okv(walkFiles(this.planningRoot));
  }

  exists(rel: string): VcsResult<boolean> {
    const abs = this.abs(rel);
    return okv(abs !== null && fs.existsSync(abs));
  }

  remove(rel: string): VcsResult<void> {
    const abs = this.abs(rel);
    if (abs === null) return { ok: false, reason: `invalid planning path: ${rel}`, indeterminate: false };
    try { fs.rmSync(abs, { force: true }); return okv(undefined); } catch (e) { return ioFail(`remove ${rel}`, e); }
  }

  artifactId(rel: string): VcsResult<string | null> {
    const ex = this.exists(rel);
    return ex.ok ? okv(ex.value ? '' : null) : ex;
  }
}
