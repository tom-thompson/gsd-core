# Keep planning docs out of a shared repo

You are working in a team repository and want GSD's `.planning/` artifacts — PLAN.md, SUMMARY.md,
ROADMAP.md, STATE.md — to stay out of the check-ins your teammates read.

There are two ways to do it:

- **Use the wiki store (recommended).** Planning docs live in the repository's Fossil wiki, and
  `.planning/` becomes a local mirror that never enters the checkout's managed files. Nothing under
  `.planning/` is committed, and the docs keep their history as wiki versions. The pages still travel
  with the repository when it syncs, so anyone who clones or syncs it can read them.
- **Keep the files store and stop committing them.** `.planning/` stays on your machine only, with no
  history. Use this when the planning docs must not reach the shared repository at all.

## Option A: the wiki store

New projects created with `/gsd-new-project` in a Fossil checkout already use it
(`planning.store: "wiki"`). For an existing project, upload the tree once:

```bash
gsd-tools planning import
```

Import writes every `.planning/` doc to a wiki page `GSD/<path>`, sets `planning.store` to `"wiki"`,
writes the mirror index (`.planning/.wiki-index.json`) and adds `.planning` to the repository's local
`ignore-glob` setting. From then on `gsd-tools planning pull` refreshes the mirror at session start and
when a workflow starts, and the `gsd-planning-wiki-sync` hook pushes each Write or Edit under
`.planning/` to its page. `gsd-tools planning status` shows where the mirror and the wiki stand.

If the project versions its ignore rules in `.fossil-settings/ignore-glob`, import cannot change the
local setting (the versioned file overrides it) and reports `ignore_glob: not set: ...`. Add a
`.planning` line to that file and commit it.

Import does not stop Fossil managing files that were already committed. If `.planning/` was in
earlier check-ins, finish with [step 3 below](#3-stop-fossil-managing-files-it-already-tracks).

These always stay on your machine and are never uploaded, whichever store you use: `config.json`,
machine-local state (locks, sessions, claims, the active-workstream pointer), dot-files, and the caches
under `graphs/`, `intel/`, `sessions/`, `locks/`, `cache/`, `tmp/`, `autopause/`, `checkouts/`,
`worktrees/` and `metrics/`.

Coming from git? [Migrating from git to Fossil](../migration/git-to-fossil.md) covers the history
import and `planning import` together.

## Option B: local-only files

This takes four steps, and the third is the one people miss.

### 1. Turn off doc commits

```bash
gsd-tools config-set planning.store files
gsd-tools config-set planning.commit_docs false
```

`gsd-tools query commit` now returns a `skipped` envelope instead of committing, and every workflow
that writes a planning artifact honors it.

### 2. Ignore the directory

```bash
gsd-tools vcs ignore-local .planning
```

This appends `.planning` to the repository's local (unversioned) `ignore-glob` setting, so
`fossil add`, `fossil addremove` and `fossil extras` skip the directory. A `.gitignore` file has no
effect on Fossil. If the project versions `.fossil-settings/ignore-glob`, the command refuses, because
that file overrides the setting: add a `.planning` line to the file instead and commit it.

This is also enough on its own: when `.planning/` matches the `ignore-glob` and `config.json` sets
no explicit value, GSD resolves `commit_docs` to `false` (the skip reason keeps its git-era name,
`skipped_gitignored`). Setting it explicitly in step 1 is clearer, and it survives someone later
editing the `ignore-glob`.

### 3. Stop Fossil managing files it already tracks

<a id="3-untrack-what-git-is-already-tracking"></a>

**This is the step that catches people out.** The `ignore-glob` only stops Fossil picking up *new*
files. It has no effect on files already committed — Fossil keeps managing those, so a plain
`fossil commit` with no file list keeps committing their changes even though steps 1 and 2 are both
done.

Because GSD's default is `commit_docs: true`, most existing projects already have `.planning/`
in history, which makes this the common case rather than an edge case.

```bash
fossil forget .planning
fossil commit -m "chore: stop tracking planning docs"
```

`fossil forget` only stops Fossil managing the files — your files on disk are untouched, and the
earlier versions stay in the repository's history.

To check whether this applies to you before running it:

```bash
fossil ls .planning
```

Any output means Fossil is still managing those paths.

### 4. Keep search working

`rg` honors `.gitignore` and `.ignore` files, not Fossil's `ignore-glob`, so steps 1-3 do not hide
`.planning/` from searches. If the project also has a `.gitignore` or `.ignore` file that lists
`.planning/`, turn on:

```bash
gsd-tools config-set planning.search_gitignored true
```

This adds `--no-ignore` to GSD's broad searches so `.planning/` is still found locally.

## Verify

```bash
gsd-tools validate health
```

A clean result means you are done. If you skipped step 3, you will see:

```
W029  .planning/ matches an ignore-glob but is still managed by Fossil
      Fix: Run `fossil forget .planning` and commit to stop managing it, keeping its ignore-glob entry
```

`W029` is advisory. GSD will not forget files for you, and `--repair` deliberately does not act on
it — the commit that drops the files from the next version is yours to time.

## Notes

- **A deliberate force-add also raises `W029`.** If you intentionally keep one file managed under an
  otherwise-ignored `.planning/` (`fossil add --force .planning/decisions.md`), the warning still
  appears. There is no reliable way to tell an intentional force-add from the accidental case, so the
  warning is expected there too.
- **Teammates who update to your step-3 check-in** will see the files disappear from their checkout's
  managed files. That is the intended effect — the files leave the next version, not the history —
  but say so in the check-in comment so it is not a surprise.

## Per-phase override

You just made the whole project local-only in step 1. If instead you want ONE phase's artifacts —
say, an architecture or ADR phase whose PLAN.md and REQUIREMENTS.md are worth sharing with the
team — committed while every other phase stays local, set a `phase_commit_docs` entry for that
phase's number instead of (or on top of) the project-wide switch:

```bash
gsd-tools config-set planning.commit_docs false
gsd-tools config-set phase_commit_docs.03 true
```

```json
{
  "planning": { "commit_docs": false },
  "phase_commit_docs": { "03": true }
}
```

Now `gsd-tools query commit` commits phase 03's artifacts normally, and skips (with the
`skipped_commit_docs_phase_false`-or-`skipped_commit_docs_false` reason depending on which tier
decided) every other phase's — the project-wide setting from step 1 still governs everything
`phase_commit_docs` does not name. This applies to the files store: under the wiki store the
mirror's `ignore-glob` entry keeps `.planning/` out of check-ins, and a phase's docs are shared as
wiki pages instead.

A few things worth knowing before you rely on this:

- **The phase-id form doesn't matter.** `phase_commit_docs.3`, `phase_commit_docs.03`, and (if your
  project uses a `project_code`) `phase_commit_docs.PROJ-03` all resolve to the same entry — GSD
  normalizes the phase number before lookup, the same way it does everywhere else phase numbers are
  compared.
- **It only applies to a commit that names a phase-scoped file.** `gsd-tools query commit` resolves
  the phase from the `--files` and `--files-removed` paths you pass it (via the
  `.planning/phases/<phase-dir>/…` segment). A commit that names no phase file — e.g. a bare
  `ROADMAP.md` update — has no phase to look up, so `phase_commit_docs` never applies to it
  and the project-wide setting governs, same as before this feature existed.
- **It's per phase, not per artifact.** You cannot commit a phase's ADR but suppress its SUMMARY
  within the same commit; the override applies to the whole phase.
- **Reverse direction works too.** With the project-wide default (`commit_docs: true`), set
  `phase_commit_docs.<phase-id> false` to suppress just one noisy execution phase while everything
  else commits normally.

Full precedence order (highest wins): `phase_commit_docs.<phase-id>` → explicit `commit_docs` /
`planning.commit_docs` → Fossil `ignore-glob` auto-detect → the manifest default. See
[Configuration reference — per-phase override](../CONFIGURATION.md#per-phase-override-phase_commit_docs)
for the complete rules, including how a non-boolean value is handled.

## Pre-commit guard hook (optional)

Steps 1-4 stop **GSD's own** commit path from writing `.planning/`. They do not stop a plain
`fossil commit` — run by hand, by a teammate, or by a script outside GSD's own tooling — from
committing `.planning/` files Fossil still manages or that someone names explicitly.
`gsd-tools commit-docs-guard enable` closes that specific gap by registering a Fossil
`before-commit` hook that refuses any check-in containing `.planning/` files while `commit_docs`
resolves to `false`. Resolution honors the full precedence chain above — including a
`phase_commit_docs.<phase-id>` override for the phase those files belong to — the same resolution
`gsd-tools commit`/`query commit` uses, so the hook never contradicts them.

This is opt-in only — no GSD install path wires it in for you:

```bash
gsd-tools commit-docs-guard enable
```

`enable` writes a guard script beside the repository file (`<repository>.gsd-commit-docs-guard.sh`)
and registers it with `fossil hook` as a `before-commit` hook. Hooks belong to the repository, so the
guard covers every checkout of it, including GSD's executor checkouts. Fossil runs every hook of a
type in turn, so an existing `before-commit` hook is left alone.

If a check-in would violate `commit_docs`, the hook blocks it, names the `.planning/` files, and
suggests committing only the other files (`fossil commit -m "<message>" <file>...`), matching
`gsd-tools check-commit`'s own message. Remove it with:

```bash
gsd-tools commit-docs-guard disable
```

**Enable refuses rather than guesses** in two situations, each reported with a reason:

- **A script already sits at the guard's path and GSD did not write it.** The file is left
  byte-for-byte unchanged; wire the check into your own hook by hand (`gsd-tools check-commit --raw`
  is the check to add).
- **The current directory is not a Fossil checkout** (or `fossil` could not answer).

`enable`/`disable` are idempotent and safe to script: a second `enable` is a no-op that reports
success rather than registering a second hook, and `disable` on a repository with no guard succeeds
rather than erroring. The script is identified by a stable `# gsd-core:commit-docs-guard` marker
line inside the file, checked by presence rather than exact content — appending your own line to
the installed script afterward does not make GSD stop recognizing it as its own.

Windows note: Fossil runs the guard as `bash <script>`, so `bash` (for example Git Bash) must be on
`PATH`.

## If you need parallel executors, use the other posture instead

Neither option stops parallel executors. An executor checkout is opened from a check-in, so an
ignored `.planning/` is not inside it — but `gsd-tools` run in an executor checkout that has no
`.planning/` of its own resolves the main checkout's through the checkout's `.gsd-checkout.json`
marker, so executors read the same planning tree.

What differs is history. Under the wiki store every page edit is a wiki version, so planning history
survives. Under Option B nothing records planning changes, so `/gsd-undo` and revert paths have
nothing to restore for `.planning/`. If you need that history but not in the code's check-ins, use
the wiki store.

## Related

- [Configuration reference — `planning.store` and `planning.commit_docs`](../CONFIGURATION.md#planning-settings)
- [Configuration reference — auto-detection and the managed-files caveat](../CONFIGURATION.md#auto-detection)
- [Configuration reference — per-phase override](../CONFIGURATION.md#per-phase-override-phase_commit_docs)
- [Configuration reference — the before-commit guard hook](../CONFIGURATION.md#commit_docs-pre-commit-guard-opt-in)
- [Migrating from git to Fossil](../migration/git-to-fossil.md)
