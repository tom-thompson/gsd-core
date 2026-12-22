# How to isolate work with workspaces

**Goal:** Create a fully isolated GSD environment — separate Fossil checkout, independent `.planning/` root, and optionally multiple repositories — for feature branches or multi-repo work.

**Prerequisites:** `fossil` is on your `PATH` (both strategies need it), and every source repo is a Fossil checkout. For multi-repo workspaces, the target repos exist on your local machine or are accessible by path.

---

## What workspaces are

A workspace is a self-contained environment that pairs one or more Fossil checkouts (or clones) with its own `.planning/` root directory. Each workspace has:

- Its own `.planning/` directory that is **completely independent** from the source repo's `.planning/` — not a subdirectory of it
- Its own `WORKSPACE.md` manifest tracking member repos
- A second checkout of each specified repo (default: another `fossil open` of the same repository file) or a full `fossil clone`, on a dedicated branch (default: `workspace/<name>`)

Workspaces live under `~/gsd-workspaces/<name>/` by default.

```
~/gsd-workspaces/
└── feature-b/
    ├── WORKSPACE.md        ← manifest
    ├── .planning/          ← fully independent GSD state
    │   ├── PROJECT.md
    │   ├── ROADMAP.md
    │   └── ...
    ├── hr-ui/              ← checkout or clone of hr-ui repo
    └── ZeymoAPI/           ← checkout or clone of ZeymoAPI repo
```

Because the workspace's `.planning/` is separate from the source repos, there is no overlap or conflict with planning state that exists in the source repos themselves.

---

## Create a workspace for multiple repos

```bash
/gsd-workspace --new --name feature-b --repos hr-ui,ZeymoAPI
```

GSD creates a new `workspace/feature-b` branch in each of `hr-ui` and `ZeymoAPI`, opens a second checkout of each repository file on that branch inside `~/gsd-workspaces/feature-b/`, writes `WORKSPACE.md`, and creates an empty `.planning/` directory ready for `/gsd-new-project`.

To customise the location:

```bash
/gsd-workspace --new --name feature-b --repos hr-ui,ZeymoAPI --path /projects/feature-b
```

---

## Create a workspace for the current repo

When you want feature-branch isolation on a single repo — independent branch, independent `.planning/`, no state bleed from main:

```bash
/gsd-workspace --new --name payments-rework --repos .
```

The `.` tells GSD to open a second checkout of the current repo. The checkout is on `workspace/payments-rework`. Because it shares the source's repository file, every check-in made in the workspace is visible to the source checkout at once, with no sync.

To force a full clone instead (an independent repository file made with `fossil clone`, which syncs back to the source only when you run `fossil sync`):

```bash
/gsd-workspace --new --name payments-rework --repos . --strategy clone
```

---

## Specify a branch explicitly

```bash
/gsd-workspace --new --name payments-rework --repos . --branch feature/payments-v2
```

The `--branch` flag sets the branch name for all repos in the workspace. Defaults to `workspace/<name>`. If the branch already exists, GSD retries with a timestamped name.

The stored strategy names stay `worktree` (a second checkout, the default) and `clone`, so existing `WORKSPACE.md` files keep working.

---

## Skip interactive questions

```bash
/gsd-workspace --new --name payments-rework --repos . --auto
```

GSD accepts all defaults without prompting.

---

## Initialise GSD inside the workspace

After creating a workspace, move into it and initialise a GSD project:

```bash
cd ~/gsd-workspaces/feature-b
/gsd-new-project
```

The `.planning/` directory inside the workspace is the root for all subsequent GSD commands run from that directory. It is entirely separate from any `.planning/` that exists in the source repos.

---

## List workspaces

```bash
/gsd-workspace --list
```

Prints all active GSD workspaces and their status.

---

## Remove a workspace

```bash
/gsd-workspace --remove feature-b
```

GSD runs `fossil close` on each repo's checkout, then deletes the workspace directory. `fossil close` refuses a checkout with uncommitted changes, so GSD stops before deleting anything if one fails; commit or `fossil stash` the changes first. Branches and check-ins made in a second checkout stay in the source repository.

---

## When to use workspaces instead of workstreams

Choose workspaces when:

- You are working across **multiple repositories** that need to be co-ordinated under one GSD project (e.g., an API repo and a UI repo that ship together)
- You need a **separate checkout** with its own branch, lock files, and build artefacts per feature — so builds and dependency installs in one environment cannot affect another
- You want a **wholly independent `.planning/` root** rather than a subdirectory of the main repo's `.planning/`
- You are following an issue-driven workflow where each tracker issue maps to a workspace (see [Drive GSD from a tracker issue](drive-gsd-from-a-tracker-issue.md))

Choose [workstreams](work-in-parallel-with-workstreams.md) instead when:

- All the work lives in **one repository** and shares the same Fossil history
- You want to run `/gsd-plan-phase` or `/gsd-discuss-phase` on different concern areas concurrently — API, UI, infra — without context bleed between their `STATE.md` files
- You do not need a separate checkout per concern; switching planning context is sufficient

---

## Related

- [Work in parallel with workstreams](work-in-parallel-with-workstreams.md)
- [Drive GSD from a tracker issue](drive-gsd-from-a-tracker-issue.md)
- [Commands](../COMMANDS.md)
- [docs index](../README.md)
