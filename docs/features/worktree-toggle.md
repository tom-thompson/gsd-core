---
id: 66
title: Worktree Toggle
group: v1.31 Features
---

**Config:** `workflow.use_worktrees: false`

**Purpose:** Disable executor isolation for users who prefer sequential execution. Isolated executors each run in their own Fossil checkout (`fossil open` of the one repository file, on its own `gsd/<phase>-<plan>` branch) that GSD creates with `gsd-tools checkout create` and merges back to `trunk` with `gsd-tools checkout merge`; the key keeps its historical `worktrees` name.

**Requirements:**
- REQ-WORKTREE-01: System MUST respect `workflow.use_worktrees` setting when deciding isolation strategy
- REQ-WORKTREE-02: System MUST default to `true` (executor checkouts enabled) for backward compatibility
- REQ-WORKTREE-03: System MUST fall back to sequential execution when executor checkouts are disabled

**Config:**
| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `workflow.use_worktrees` | boolean | `true` | When `false`, disables per-executor Fossil checkouts (sequential execution in the main checkout) |
