---
id: 87
title: Commit-Docs Guard Hook
group: v1.32 Features
---

**Hook:** Fossil `before-commit` hook, registered with `gsd-tools commit-docs-guard enable` (removed with `commit-docs-guard disable`); it runs `gsd-tools check-commit`

**Purpose:** Repository hook that enforces the `commit_docs` configuration (including any `phase_commit_docs.<phase-id>` override), preventing `.planning/` files from being committed when `planning.commit_docs` is `false`.

**Requirements:**
- REQ-COMMITDOCS-01: Hook MUST inspect every `fossil commit` for `.planning/` files, reading the files being committed from the commit description Fossil hands the hook (Fossil has no staging index)
- REQ-COMMITDOCS-02: Hook MUST block commits containing `.planning/` files when `commit_docs` is `false`
- REQ-COMMITDOCS-03: Hook MUST be advisory — does not block when `commit_docs` is `true` or absent
