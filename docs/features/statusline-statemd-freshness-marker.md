---
id: 162
title: Statusline STATE.md Freshness Marker
group: v1.7.0 Features
---

**Config key:** `statusline.show_state_freshness` (default `false`)

**Purpose:** A solo developer returning to a project after time away reads "Phase 4, executing" in `STATE.md` and acts on it — without noticing the codebase has moved 40 commits since that line was written. `/gsd-health` reports this as `W024`, but only if the user thinks to run it. The statusline is the one surface seen continuously without asking (#2734).

**Behavior:** Renders `state ~N commits back` inside the GSD-state segment when `STATE.md` carries a `state_head` stamp (#2573) and the check-in the Fossil checkout is on is at least `STATE_HEAD_ADVISORY_COMMITS` (20) check-ins past it. Both statusline formats carry it — the default renderer and the compact `statusline.state_format` one.

**The threshold is 20, deliberately not 1.** The reasoning is in [Read the statusline freshness marker](../how-to/read-the-statusline-freshness-marker.md).

**It degrades to silence rather than to a wrong answer.** The marker is absent — never "fresh" — when the stamp is malformed, when the project root does not hold its own checkout database (`.fslckout` / `_FOSSIL_`; an enclosing unrelated checkout would otherwise answer), in a `planning.sub_repos` workspace (the outer checkout never advances when code lands in children), when the stamp is not an ancestor of the current check-in, and when `fossil` is unavailable or slow. A freshness claim the project cannot substantiate degrades to *unknown*.

**Cost:** exactly one bounded `fossil sql` call per render, and only when enabled *and* a stamp is present — the one query answers ancestry and distance together, and repo pinning is a filesystem check rather than a subprocess. Disabled (the default) it adds none.

**A proxy, never a drift measurement.** The count includes commits that touched nothing `STATE.md` describes, and the stamp restamps on every state write — so a low count means "something wrote STATE recently", not "STATE is accurate". Rendered with a `~`; never gate on it.

**Reference:** [Configuration](CONFIGURATION.md) · [Read the statusline freshness marker](how-to/read-the-statusline-freshness-marker.md) · [ADR-2164](adr/2164-statusline-scope-boundary.md)
