---
id: 152
title: Statusline Token Count & Checkout Segment
group: v1.7.0 Features
---

**Purpose:** Opt-in statusline additions surfacing more session context.

**Behavior:** An absolute token count on the context meter (#2161) and a Fossil checkout segment (#2163) — the checkout's branch plus compact work-state markers (`trunk+2~1?3`: changes scheduled with `fossil add`/`rm`/`mv` / edited / unmanaged, or `trunk✓` when clean; Fossil has no staging area or upstream branch, so there are no ahead/behind markers) — both opt-in. The segment is enabled with `statusline.show_git: true` (the key predates the Fossil port) and is absent outside a checkout, without `fossil`, or when the bounded `fossil changes` read times out. A companion opt-in **compact GSD-state format** condenses the GSD state segment (#2162).

**Configuration:** `statusline.*`
