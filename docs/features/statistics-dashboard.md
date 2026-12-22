---
id: 30
title: Statistics Dashboard
group: Utility Features
---

**Command:** `/gsd-stats`

**Purpose:** Display project metrics — phases, plans, requirements, Fossil history, and timeline.

**Requirements:**
- REQ-STATS-01: System MUST show phase/plan completion counts
- REQ-STATS-02: System MUST show requirement coverage
- REQ-STATS-03: System MUST show Fossil check-in metrics (reported in the JSON fields `git_commits` / `git_first_commit_date`, names kept for compatibility)
- REQ-STATS-04: System MUST support multiple output formats (json, table, bar)
