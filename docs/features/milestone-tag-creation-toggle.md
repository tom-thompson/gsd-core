---
id: 141
title: Milestone Tag Creation Toggle
group: v1.42.1 Features
---

**Command:** `/gsd-complete-milestone`

**Config key:** `vcs.create_tag`

**Purpose:** Let projects with external release automation complete milestones without creating Fossil tags.

**Behavior:** `vcs.create_tag: false` skips milestone tag creation (otherwise the milestone tag is added to the current check-in with `gsd-tools vcs tag`, i.e. `fossil tag add`). The workflow still updates milestone artifacts and state.

**Requirements:**
- REQ-MILESTONE-TAG-01: Missing config MUST preserve automatic tag creation.
- REQ-MILESTONE-TAG-02: Existing tag collisions MUST fail clearly instead of overwriting tags.
- REQ-MILESTONE-TAG-03: Disabling tag creation MUST NOT skip milestone archival.

**Reference:** [Configuration Reference](CONFIGURATION.md#git-branching)
