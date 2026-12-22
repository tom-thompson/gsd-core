---
id: 130
title: Graphify Commit-Based Staleness
group: v1.41.0 Features
---

**Purpose:** Surface whether the architecture graph was built from the current commit or an older one, complementing the existing mtime-based stale signal.

**Command:** `/gsd-graphify status`

**New fields returned (graphify v0.7+ graphs):**

| Field | Type | Description |
|-------|------|-------------|
| `built_at_commit` | string | Check-in hash the graph was built from (first 7 characters) |
| `current_commit` | string | The check-in the Fossil checkout is on (first 7 characters) |
| `commits_behind` | number | How many check-ins behind the current check-in the graph is |
| `commit_stale` | boolean \| null | `true`=stale, `false`=current, `null`=unavailable (pre-v0.7, no Fossil checkout, or unreachable check-in) |

**Rendered output (when signal is available):**
```
Source commit: abc1234 (3 check-ins behind current)
```

**Security:** `built_at_commit` validated as 4–64 hex chars (Fossil mixes SHA1 and SHA3 hashes) before reaching `fossil` — a hostile `graph.json` cannot inject dashed options into argv.

**Fallback:** pre-v0.7 graphs and directories outside a Fossil checkout return `commit_stale: null`; callers fall back to the existing mtime-based `stale` flag. No behavior change for existing users.

**Reference issue:** [#3170](https://github.com/open-gsd/gsd-core/issues/3170)
