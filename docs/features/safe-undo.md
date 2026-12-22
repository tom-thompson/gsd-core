---
id: 95
title: Safe Undo
group: v1.34.0 Features
---

**Command:** `/gsd-undo --last N | --phase NN | --plan NN-MM`

**Purpose:** Roll back GSD phase or plan check-ins safely by backing them out with `fossil merge --backout` into one new check-in (history is never rewritten), with dependency checks and a hard confirmation gate before any backout is applied.

**Requirements:**
- REQ-UNDO-01: `--phase` mode MUST identify all check-ins for the phase within the phase directory's own check-in window (from the first check-in that added anything under the phase directory to the current check-in), refusing rather than widening when no window resolves
- REQ-UNDO-02: `--plan` mode MUST identify all commits for a specific plan
- REQ-UNDO-03: `--last N` mode MUST display recent GSD commits for interactive selection
- REQ-UNDO-04: System MUST check for dependent phases/plans before reverting
- REQ-UNDO-05: A confirmation gate MUST be shown before any backout is executed
