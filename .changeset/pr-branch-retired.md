---
type: Removed
pr: 99999
# pr is a placeholder: the Fossil port has no PR or issue number yet. Replace it before release.
---
**BREAKING: the pr-branch command is retired** — Fossil has no pull requests, and with the wiki store, planning docs never enter the checkout, so there is nothing to filter out. The command, its workflow and `pr-branch-patterns` are removed. `planning.pr_strict` is still accepted in config but has no effect.
