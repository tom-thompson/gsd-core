# Git 规划提交

（文件沿用历史名称；GSD 只管理 Fossil 项目。）

通过 `gsd_run query commit` 提交规划工件，它会自动检查 `commit_docs` 配置以及 `.planning/` 是否被 Fossil ignore-glob 忽略。

## 通过 CLI 提交

先传提交说明，然后用 `--files` 显式传入文件路径。`commit` 与 `commit-to-subrepo` 都应使用 `--files` 来声明要提交的路径。

对 `.planning/` 文件始终使用此方式 —— 它会自动处理 `commit_docs` 与 ignore-glob 检查：

```bash
PLANNING_ROOT=$(gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root)
: "${PLANNING_ROOT:?}"
gsd_run query commit "docs({scope}): {description}" --files "${PLANNING_ROOT}/STATE.md" "${PLANNING_ROOT}/ROADMAP.md"
```

如果 `commit_docs` 为 `false`、`.planning/` 被 ignore-glob 忽略，或针对当前提交阶段的 `phase_commit_docs.<phase-id>` 覆盖值解析为 `false`，CLI 会返回 `skipped`（带原因）。无需手动条件检查。

当 `planning.store` 为 `"wiki"` 时，规划文档以 Fossil wiki 为准，`.planning/` 只是被 ignore-glob 排除的本地镜像，因此规划文档根本不会提交到 checkout 中。

## 修改上次提交

将 `.planning/` 文件变更合并到上次提交：

```bash
gsd_run query commit "" --files .planning/codebase/*.md --amend
```

## 提交消息模式

| 命令 | 范围 | 示例 |
|------|------|------|
| plan-phase | phase | `docs(phase-03): create authentication plans` |
| execute-phase | phase | `docs(phase-03): complete authentication phase` |
| new-milestone | milestone | `docs: start milestone v1.1` |
| remove-phase | chore | `chore: remove phase 17 (dashboard)` |
| insert-phase | phase | `docs: insert phase 16.1 (critical fix)` |
| add-phase | phase | `docs: add phase 07 (settings page)` |

## 何时跳过

- config 中 `commit_docs: false`
- `.planning/` 匹配 checkout 的 Fossil ignore-glob
- 针对当前提交阶段的 `phase_commit_docs.<phase-id>` 解析为 `false` —— 仅对该阶段覆盖项目级的 `commit_docs`（原因 `skipped_commit_docs_phase_false`）
- 无变更可提交（用 `gsd_run vcs status --raw | grep " \.planning/"` 检查）
