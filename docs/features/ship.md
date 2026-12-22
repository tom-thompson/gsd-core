---
id: 6.5
title: Ship
group: Core Features
---

**Command:** `/gsd-ship [N]`

**Purpose:** Bridge local completion → shipped work in the Fossil repository. After verification passes, commit what is left (explicit file list), optionally review, merge the work branch into the default branch (`trunk`), run `fossil sync`, record the ship on the phase ticket, and track in STATE.md. Fossil has no pull requests: review happens before the merge, and the merge into `trunk` is the ship.

**Requirements:**
- REQ-SHIP-01: System MUST verify phase has passed verification before shipping
- REQ-SHIP-02: System MUST merge the work branch into `trunk` (`gsd-tools checkout merge` for `gsd/*` branches, `fossil merge` + `gsd-tools vcs commit-merge` otherwise) and `fossil sync` when a remote is configured; with `branching_strategy: none` shipping is commit + sync. A merge conflict stops the workflow and is never resolved silently
- REQ-SHIP-03: System MUST auto-generate the ship note (the merge check-in comment) from SUMMARY.md, VERIFICATION.md, and REQUIREMENTS.md
- REQ-SHIP-04: System MUST update STATE.md with shipping status
- REQ-SHIP-05: System MUST record the merge check-in and ship note on the phase ticket when tickets are in use (best-effort)
- REQ-SHIP-06: System MUST support append-only project ship-note sections configured with `ship.pr_body_sections`
- REQ-SHIP-07: System MUST refuse a phase whose ROADMAP.md record (checklist entry, progress-table Status) does not read complete, has no record, or sits in an unreadable progress table, before anything is committed or merged (`PHASE_NOT_COMPLETE`, `PHASE_NOT_RECORDED`, `ROADMAP_TABLE_UNREADABLE`; #5221)

**Prerequisites:** Phase verified and recorded complete in ROADMAP.md, `jq` installed

**Produces:** a merge check-in on `trunk` carrying the ship note, optional configured PRD-style sections, a `fossil sync`, the phase ticket updated, STATE.md updated

**User documentation:** [Custom PR Body Sections](ship-pr-body-sections.md)
