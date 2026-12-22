# How to raise the commit timeout for slow pre-commit hooks

GSD's SDK commits (`gsd-tools commit`, `commit-to-subrepo`, `pr-subrepo`) run `fossil commit`, which runs your
repository's `before-commit` hooks (`fossil hook`). If a hook (a full lint, a type-check, `lint-staged` on a large change) takes longer than the
timeout, GSD kills the commit. `gsd-tools commit` and `commit-to-subrepo` report `commit_timeout`, and all three
commands tell you to check `fossil timeline -n 1` for whether the check-in landed before you retry. `pr-subrepo` reports the timeout as an
error message that names the repo. The default is 30 seconds. This page raises it.

## 1. Confirm it is a timeout, not a hook failure

A timeout reads ``fossil commit timed out after 30s (killed, possibly mid-hook; check `fossil timeline -n 1` …)``. A hook that
rejects the commit reads `commit_failed` (`gsd-tools commit`) or `error` (`commit-to-subrepo`) with the hook's own
message. Only the first is fixed by this page.

`pr-subrepo` prints a timeout as `fossil commit timed out after Ns in <repo> (...)` and a hook rejection as
`Failed to commit in <repo>: ...`. Only the first message is a timeout.

Wait for the killed hook to finish before you retry. Killing `fossil commit` can leave the hook process running,
and a retry starts a second copy of it. Check `fossil timeline -n 1` first: the check-in may have landed before
the kill, and a retry would then commit nothing or fail.

## 2. Set the timeout

```bash
gsd-tools config-set vcs.commit_timeout_ms 120000
```

The value is milliseconds, an integer from `1` to `3600000` (one hour). `config-set` refuses anything else.
A hand-edited `.planning/config.json` can hold an invalid value. GSD ignores it and applies the 30 second default,
so a bad edit never removes the bound. These values are invalid:

- zero, a negative number, or a fraction
- a non-number, including a quoted number such as `"60000"`
- a number above one hour

A workstream's own config wins over the root config. An invalid workstream value shadows a valid root value: root
`60000` with workstream `0` gives the 30 second default. To remove the key, run
`gsd-tools config-set vcs.commit_timeout_ms null`. It deletes the key from the config file `config-set` targets (the
active workstream's file when a workstream is active). The root value then applies, else the 30 second default.

## Notes

- The key applies to all three commit sites, including sub-repo commits.
- Prefer making the hook faster over raising the timeout; the hour limit exists so a repo-controlled config file
  cannot turn the bound off.

See `vcs.commit_timeout_ms` in [the configuration reference](../CONFIGURATION.md).
