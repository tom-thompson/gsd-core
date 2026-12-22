/**
 * vcs-cli.cts: `gsd-tools vcs <op>`, the vcs.cts operations exposed to prompts so
 * prompt text never spells out raw fossil argv (ADR-XXXX Phase 5).
 *
 * Success: JSON `{ ok: true, ... }` on stdout, exit 0; with `--raw`, the bare value
 * (hash, path, one item per line, or true/false). Failure: JSON
 * `{ ok: false, op, reason, indeterminate }` plus a `[gsd] vcs.<op>:` stderr line,
 * exit 1; `indeterminate` is true when fossil could not answer (#3911). Usage
 * errors go through io.error(USAGE) like the router seam. Questions (is-clean,
 * is-ancestor) answer in the payload and exit 0 either way. Every operation runs
 * in the INVOKING checkout; relative file arguments are relative to it.
 */

import fs from 'node:fs';
import * as vcs from './vcs.cjs';
import { initProject } from './vcs-init-project.cjs';
import { cmdVcsDefaultBranch, type DefaultBranchDeps } from './vcs-default-branch.cjs';
import { resolveProjectContext } from './project-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6030 CJS interop import (io.cts is an `export =` module)
import ioMod = require('./io.cjs');

export interface VcsCliOptions {
  /** Directory the operation runs in (the invoking cwd). */
  cwd: string;
  /** Global `--raw`: print the bare value. */
  raw?: boolean;
  /** Parsed flags from the router (`parseNamedArgsOrExit` with `specFor('vcs.<op>')`). */
  flags?: Record<string, unknown>;
  /** Positional operands after `vcs <op>`. */
  operands?: string[];
  /** Test seams. */
  deps?: vcs.VcsDeps;
  /** Seam for `default-branch`, which resolves through vcs-default-branch.cts (config + fossil). */
  defaultBranchDeps?: DefaultBranchDeps;
  write?: (s: string) => void;
  writeErr?: (s: string) => void;
}

/** The operations, in help order. */
export const VCS_OPS: readonly string[] = Object.freeze([
  'root', 'prefix', 'head', 'branch', 'default-branch', 'resolve',
  'status', 'changed', 'untracked', 'tracked', 'is-clean',
  'add', 'commit', 'commit-merge', 'revert', 'stash', 'update',
  'diff', 'log', 'range', 'files', 'merge-base', 'is-ancestor', 'count',
  'tag', 'ignore-local', 'sync', 'init-project',
]);

const USAGE: Record<string, string> = {
  resolve: 'Usage: vcs resolve <checkin-name>\n',
  commit: 'Usage: vcs commit --files <path>... --message <text> [--add-new] [--remove <path>...] [--user <login>] [--branch <name>] [--allow-empty] [--no-verify]\n',
  'commit-merge': 'Usage: vcs commit-merge --message <text> [--user <login>] [--no-verify]\n',
  add: 'Usage: vcs add --files <path>...\n',
  revert: 'Usage: vcs revert (--files <path>... | --all)\n',
  stash: 'Usage: vcs stash --message <text>\n',
  update: 'Usage: vcs update <checkin-or-branch>\n',
  diff: 'Usage: vcs diff --from <checkin> [--to <checkin>] [--name-only] [--files <path>...]\n',
  range: 'Usage: vcs range --from <checkin> [--to <checkin>]\n',
  files: 'Usage: vcs files <checkin>...\n',
  'merge-base': 'Usage: vcs merge-base <checkin-a> <checkin-b>\n',
  'is-ancestor': 'Usage: vcs is-ancestor <ancestor> <descendant>\n',
  count: 'Usage: vcs count <from> <to>\n',
  tag: 'Usage: vcs tag <name> [<checkin>] [--message <text>]\n',
  'ignore-local': 'Usage: vcs ignore-local <glob>\n',
  'init-project': 'Usage: vcs init-project [--name <name>] [--repo-dir <dir> | --repository <file.fossil>] [--ignore-git] [--use-existing] [--ignore <glob>...]\n',
};

/** Split list-flag values: each token may itself be a comma-separated list. */
function listValue(v: unknown): string[] {
  const items = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  const out: string[] = [];
  for (const item of items) {
    for (const part of String(item).split(',')) {
      const t = part.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

function strValue(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/**
 * Run one `vcs` operation. Returns the process exit code it set (0 or 1; usage errors throw through io.error),
 * so in-process callers and tests can assert it without reading process state.
 */
export function cmdVcs(op: string, opts: VcsCliOptions): number {
  const write = opts.write ?? ((s: string) => { fs.writeSync(1, s); });
  const writeErr = opts.writeErr ?? ((s: string) => { process.stderr.write(s); });
  const flags = opts.flags ?? {};
  const operands = opts.operands ?? [];
  const deps = opts.deps ?? {};
  const cwd = opts.cwd;

  // Same channel as the router's flag rejections: a USAGE error (exit code per the exit contract).
  const usage = (text: string): number => ioMod.error(text.trim(), ioMod.ERROR_REASON.USAGE);
  const emit = (payload: Record<string, unknown>, rawValue: string): number => {
    write(opts.raw ? (rawValue.endsWith('\n') || rawValue === '' ? rawValue : `${rawValue}\n`) : `${JSON.stringify({ ok: true, ...payload }, null, 2)}\n`);
    return 0;
  };
  const failed = (r: { reason: string; indeterminate: boolean }): number => {
    writeErr(`[gsd] vcs.${op}: ${r.reason.trim()}\n`);
    write(`${JSON.stringify({ ok: false, op, reason: r.reason.trim(), indeterminate: r.indeterminate }, null, 2)}\n`);
    process.exitCode = 1;
    return 1;
  };
  const lines = (xs: string[]): string => xs.join('\n');

  switch (op) {
    case 'root': {
      const r = vcs.repoRoot(cwd, deps);
      return r.ok ? emit({ root: r.value }, r.value) : failed(r);
    }
    case 'prefix': {
      const r = vcs.relativePrefix(cwd, deps);
      return r.ok ? emit({ prefix: r.value }, r.value) : failed(r);
    }
    case 'head': {
      const r = vcs.headId(cwd, deps);
      return r.ok ? emit({ head: r.value }, r.value) : failed(r);
    }
    case 'branch': {
      const r = vcs.currentBranch(cwd, deps);
      return r.ok ? emit({ branch: r.value }, r.value) : failed(r);
    }
    case 'default-branch': {
      // The branch work merges into: vcs.base_branch, else the repository main-branch setting, else trunk.
      // `--is-protected <branch>` answers from vcs.protected_branches and fails closed (#3057). Both
      // delegate to cmdVcsDefaultBranch, which `git base-branch` (kept as an alias) also calls.
      let out = '';
      const seam: DefaultBranchDeps = { ...(opts.defaultBranchDeps ?? {}), write: (s: string) => { out += s; }, writeDiagnostic: writeErr };
      const ctx = resolveProjectContext(cwd, { explicit: cwd });
      if (flags['is-protected'] !== undefined && flags['is-protected'] !== null) {
        const branch = strValue(flags['is-protected']);
        cmdVcsDefaultBranch(ctx, ['--is-protected', branch], seam);
        const isProtected = out.trim() === 'true';
        return emit({ branch, is_protected: isProtected }, String(isProtected));
      }
      cmdVcsDefaultBranch(ctx, [], seam);
      const branch = out.trim();
      return emit({ branch }, branch);
    }
    case 'resolve': {
      if (!operands[0]) return usage(USAGE.resolve);
      const r = vcs.resolveCheckin(cwd, operands[0], deps);
      return r.ok ? emit({ name: operands[0], id: r.value }, r.value) : failed(r);
    }
    case 'status': {
      const r = vcs.status(cwd, deps);
      return r.ok ? emit({ clean: r.value.length === 0, files: r.value }, lines(r.value.map(f => `${f.status} ${f.path}`))) : failed(r);
    }
    case 'changed': {
      const r = vcs.changedFiles(cwd, deps);
      return r.ok ? emit({ files: r.value }, lines(r.value)) : failed(r);
    }
    case 'untracked': {
      const r = vcs.untrackedFiles(cwd, deps);
      return r.ok ? emit({ files: r.value }, lines(r.value)) : failed(r);
    }
    case 'tracked': {
      const r = vcs.trackedFiles(cwd, deps);
      return r.ok ? emit({ files: r.value }, lines(r.value)) : failed(r);
    }
    case 'is-clean': {
      const r = vcs.isClean(cwd, deps);
      return r.ok ? emit({ clean: r.value }, String(r.value)) : failed(r);
    }
    case 'add': {
      const files = listValue(flags.files);
      if (files.length === 0) return usage(USAGE.add);
      const r = vcs.addFiles(cwd, files, deps);
      return r.ok ? emit({ added: files }, lines(files)) : failed(r);
    }
    case 'commit': {
      const message = strValue(flags.message);
      const files = listValue(flags.files);
      const removed = listValue(flags.remove);
      const allowEmpty = flags['allow-empty'] === true;
      if (!message.trim() || (files.length === 0 && removed.length === 0 && !allowEmpty)) return usage(USAGE.commit);
      if (removed.length > 0) {
        const forgot = vcs.forgetFiles(cwd, removed, deps);
        if (!forgot.ok) return failed(forgot);
      }
      const all = [...files, ...removed];
      const commitOpts: vcs.CommitOptions = { message, files: all, addNew: flags['add-new'] === true, allowEmpty };
      const user = strValue(flags.user);
      const branch = strValue(flags.branch);
      if (user) commitOpts.user = user;
      if (branch) commitOpts.branch = branch;
      // `--no-verify` skips fossil's before-commit hooks (workflow.worktree_skip_hooks).
      if (flags['no-verify'] === true) commitOpts.noVerify = true;
      // addFiles must not see the forgotten paths: add only the --files list.
      if (commitOpts.addNew && files.length > 0) {
        const added = vcs.addFiles(cwd, files, deps);
        if (!added.ok) return failed(added);
      }
      commitOpts.addNew = false;
      const r = vcs.commitFiles(cwd, commitOpts, deps);
      return r.ok ? emit({ id: r.value, files: all, ...(user ? { user } : {}), ...(branch ? { branch } : {}) }, r.value) : failed(r);
    }
    case 'commit-merge': {
      const message = strValue(flags.message);
      if (!message.trim()) return usage(USAGE['commit-merge']);
      const user = strValue(flags.user);
      const mergeOpts: { message: string; user?: string; noVerify?: boolean } = { message };
      if (user) mergeOpts.user = user;
      if (flags['no-verify'] === true) mergeOpts.noVerify = true;
      const r = vcs.commitMerge(cwd, mergeOpts, deps);
      return r.ok ? emit({ id: r.value }, r.value) : failed(r);
    }
    case 'revert': {
      const files = listValue(flags.files);
      const all = flags.all === true;
      if ((files.length === 0) === !all) return usage(USAGE.revert);
      const r = vcs.revertFiles(cwd, files, deps);
      return r.ok ? emit({ reverted: all ? 'all' : files }, all ? 'all' : lines(files)) : failed(r);
    }
    case 'stash': {
      const message = strValue(flags.message);
      if (!message.trim()) return usage(USAGE.stash);
      const r = vcs.stash(cwd, message, deps);
      return r.ok ? emit({ stashed: true, message }, 'true') : failed(r);
    }
    case 'update': {
      if (!operands[0]) return usage(USAGE.update);
      const r = vcs.update(cwd, operands[0], deps);
      if (!r.ok) return failed(r);
      const head = vcs.headId(cwd, deps);
      return emit({ to: operands[0], head: head.ok ? head.value : null }, head.ok ? head.value : '');
    }
    case 'diff': {
      const from = strValue(flags.from);
      if (!from) return usage(USAGE.diff);
      const to = strValue(flags.to) || 'current';
      if (flags['name-only'] === true) {
        const r = vcs.diffRange(cwd, from, to, deps);
        return r.ok ? emit({ from, to, files: r.value }, lines(r.value.map(f => f.path))) : failed(r);
      }
      const r = vcs.diffText(cwd, from, to, listValue(flags.files), deps);
      return r.ok ? emit({ from, to, diff: r.value }, r.value) : failed(r);
    }
    case 'log': {
      const limitRaw = strValue(flags.limit);
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 20;
      if ((limitRaw !== '' && !/^\s*\d+\s*$/.test(limitRaw)) || !(limit > 0)) {
        return usage('Usage: vcs log [--limit <n>] [--branch <name>]\n');
      }
      const branch = strValue(flags.branch);
      const r = vcs.timeline(cwd, branch ? { limit, branch } : { limit }, deps);
      return r.ok ? emit({ entries: r.value }, lines(r.value.map(e => `${e.id} ${e.date} ${e.user} [${e.branch}] ${e.comment.split(/\r?\n/)[0]}`))) : failed(r);
    }
    case 'range': {
      const from = strValue(flags.from);
      if (!from) return usage(USAGE.range);
      const to = strValue(flags.to) || 'current';
      const r = vcs.checkinsInRange(cwd, from, to, deps);
      return r.ok ? emit({ from, to, entries: r.value }, lines(r.value.map(e => `${e.id} ${e.comment.split(/\r?\n/)[0]}`))) : failed(r);
    }
    case 'files': {
      if (operands.length === 0) return usage(USAGE.files);
      const ids: string[] = [];
      for (const name of operands) {
        const id = vcs.resolveCheckin(cwd, name, deps);
        if (!id.ok) return failed(id);
        ids.push(id.value);
      }
      const r = vcs.filesTouched(cwd, ids, deps);
      return r.ok ? emit({ checkins: ids, files: r.value }, lines(r.value)) : failed(r);
    }
    case 'merge-base': {
      if (operands.length !== 2) return usage(USAGE['merge-base']);
      const r = vcs.mergeBase(cwd, operands[0], operands[1], deps);
      return r.ok ? emit({ base: r.value }, r.value) : failed(r);
    }
    case 'is-ancestor': {
      if (operands.length !== 2) return usage(USAGE['is-ancestor']);
      const r = vcs.isAncestor(cwd, operands[0], operands[1], deps);
      return r.ok ? emit({ ancestor: operands[0], descendant: operands[1], is_ancestor: r.value }, String(r.value)) : failed(r);
    }
    case 'count': {
      if (operands.length !== 2) return usage(USAGE.count);
      const r = vcs.checkinCount(cwd, operands[0], operands[1], deps);
      return r.ok ? emit({ from: operands[0], to: operands[1], count: r.value }, String(r.value)) : failed(r);
    }
    case 'tag': {
      const name = operands[0];
      if (!name || operands.length > 2) return usage(USAGE.tag);
      if (!vcs.isValidTagName(name)) return failed({ reason: `invalid tag name: ${name}`, indeterminate: false });
      const target = vcs.resolveCheckin(cwd, operands[1] ?? 'current', deps);
      if (!target.ok) return failed(target);
      const existing = vcs.checkinsWithTag(cwd, name, deps);
      if (existing.ok && existing.value.length > 0) {
        return failed({ reason: `tag ${name} already exists on ${existing.value.join(', ')}`, indeterminate: false });
      }
      const message = strValue(flags.message);
      const r = vcs.tagCheckin(cwd, name, target.value, message || undefined, deps);
      return r.ok ? emit({ tag: name, id: target.value, ...(message ? { message } : {}) }, target.value) : failed(r);
    }
    case 'ignore-local': {
      if (!operands[0] || operands.length > 1) return usage(USAGE['ignore-local']);
      const r = vcs.ignoreLocal(cwd, operands[0], deps);
      return r.ok ? emit({ glob: operands[0] }, operands[0]) : failed(r);
    }
    case 'init-project': {
      // ADR-XXXX Phase 7: give the invoking directory a Fossil checkout when it has none (src/vcs-init-project.cts).
      if (operands.length > 0) return usage(USAGE['init-project']);
      const r = initProject({
        dir: cwd,
        name: strValue(flags.name) || undefined,
        repoDir: strValue(flags['repo-dir']) || undefined,
        repository: strValue(flags.repository) || undefined,
        ignoreGit: flags['ignore-git'] === true,
        useExisting: flags['use-existing'] === true,
        ignore: listValue(flags.ignore),
      }, deps);
      return r.ok ? emit({ ...r.value }, r.value.action) : failed(r);
    }
    case 'sync': {
      const r = vcs.sync(cwd, deps);
      return r.ok ? emit({ synced: true }, 'true') : failed(r);
    }
    default:
      return usage(`Unknown vcs operation: ${op || '(none)'}. Available: ${VCS_OPS.join(', ')}\n`);
  }
}
