<planning_config>

`.planning/` 目录行为的配置选项。

<config_schema>
```json
"planning": {
  "commit_docs": true,
  "search_gitignored": false
},
"vcs": {
  "branching_strategy": "none",
  "base_branch": null,
  "phase_branch_template": "gsd/phase-{phase}-{slug}",
  "milestone_branch_template": "gsd/{milestone}-{slug}",
  "quick_branch_template": null
}
```

| 选项 | 默认值 | 描述 |
|--------|---------|-------------|
| `commit_docs` | `true` | 是否将规划工件提交到 Fossil 仓库 |
| `search_gitignored` | `false` | 在广泛 rg 搜索中添加 `--no-ignore` |
| `vcs.branching_strategy` | `"none"` | 分支策略：`"none"`、`"phase"` 或 `"milestone"` |
| `vcs.base_branch` | `null`（自动检测） | 合并的目标分支。为 `null` 时自动检测仓库的 `main-branch` 设置，回退为 `"trunk"` |
| `vcs.protected_branches` | （无） | 可选的非空字符串数组，列出额外应触发受保护分支警告的共享分支 |
| `vcs.create_tag` | `true` | 里程碑完成时创建 Fossil 标签 |
| `vcs.commit_timeout_ms` | `30000` | 每次 SDK `fossil commit` 的超时（毫秒，1–3600000）；提交前钩子较慢时调大 |
| `vcs.repo_tagging` | `"single"` | 里程碑标签模式：`"single"` 或 `"per_repo"`（为每个已配置仓库记录一条发布记录） |
| `vcs.phase_branch_template` | `"gsd/phase-{phase}-{slug}"` | 阶段策略的分支模板 |
| `vcs.milestone_branch_template` | `"gsd/{milestone}-{slug}"` | 里程碑策略的分支模板 |
| `vcs.quick_branch_template` | `null` | 快速任务运行的可选分支模板 |
| `workflow.use_worktrees` | `true` | 执行器代理是否在各自的 Fossil checkout 中运行（`gsd_run checkout create`；键名沿用历史名称）。设为 `false` 则禁用 checkout 隔离，代理在主 checkout 中顺序执行 |

> 旧的 `git.*` 配置段在首次加载配置时会自动迁移：每个 `git.<key>` 移到 `vcs.<key>`；如果 `vcs` 下已设置同名键，则以 `vcs` 的值为准。`planning.pr_strict` 已随 `gsd-pr-branch` 一起退役，不再被读取。
</config_schema>

<planner_stall_detection>

`planner.stall_detection_enabled` 默认为 `true`，控制标准规划器、分块规划器、计划检查器和修订规划器的有界停滞检测。运行 `gsd config-set planner.stall_detection_enabled false` 可跳过 watchdog 轮询，并通过运行时原生完成机制等待每个 agent。**警告：** `false` 会放弃运行时丢失完成回传时的有界恢复；可能需要中断并使用现有文件系统回退。

</planner_stall_detection>

<commit_docs_behavior>

**当 `commit_docs: true`（默认）：**
- 规划文件正常提交
- SUMMARY.md、STATE.md、ROADMAP.md 在 Fossil 中跟踪
- 规划决策的完整历史保留

**当 `commit_docs: false`：**
- 跳过 `.planning/` 文件的所有提交
- 在 checkout 中忽略 `.planning/`：`gsd_run vcs ignore-local '.planning/*'`（或加入受版本控制的 `.fossil-settings/ignore-glob`）
- 适用于：OSS 贡献、客户项目、保持规划私有

**`planning.store: "wiki"` 时：** 规划文档以 Fossil wiki 为准（`.planning/<path>.md` 对应页面 `GSD/<path>`），`.planning/` 只是被 ignore-glob 排除的本地镜像，规划文档根本不在 checkout 中，也不会被提交。`gsd-tools planning pull` 填充镜像，`gsd-planning-wiki-sync` 钩子把每次写入推送到对应页面。

**使用 `gsd_run query`（推荐）：**

```bash
# 提交时自动检查 commit_docs + ignore-glob：
gsd_run query commit "docs: update state" --files .planning/STATE.md

# 通过 state load 加载配置（返回 JSON）：
INIT=$(gsd_run query state.load)
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
# commit_docs 在 JSON 输出中可用

# 或使用包含 commit_docs 的 init 命令：
INIT=$(gsd_run query init.execute-phase "1")
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
# commit_docs 包含在所有 init 命令输出中
```

**自动检测：** 如果 `.planning/` 匹配 checkout 的 Fossil `ignore-glob`，无论 config.json 如何，`commit_docs` 自动为 `false`（跳过原因沿用历史名称 `skipped_gitignored`）。这防止用户忽略 `.planning/` 时出现提交错误。

**按阶段覆盖：** `phase_commit_docs.<phase-id>`（如 `phase_commit_docs.03`）仅对单个阶段覆盖 `commit_docs`，优先于显式配置值和 ignore-glob 自动检测。

**通过 CLI 提交（自动处理检查）：**

```bash
gsd_run query commit "docs: update state" --files .planning/STATE.md
```

CLI 在内部检查 `commit_docs` 配置和 ignore-glob 状态 —— 无需手动条件判断。

</commit_docs_behavior>

<search_behavior>

**当 `search_gitignored: false`（默认）：**
- 标准 rg 行为（尊重 .gitignore 等忽略文件；注意 rg 不读取 Fossil 的 ignore-glob）
- 直接路径搜索有效：`rg "pattern" .planning/` 找到文件
- 广泛搜索跳过被 rg 忽略文件列出的路径：若 `.planning/` 在其中，`rg "pattern"` 会跳过它

**当 `search_gitignored: true`:**
- 在应该包含 `.planning/` 的广泛 rg 搜索中添加 `--no-ignore`
- 仅在搜索整个仓库并期望 `.planning/` 匹配时需要

**注意：** 大多数 GSD 操作使用直接文件读取或显式路径，无论忽略状态如何都有效。

</search_behavior>

<setup_uncommitted_mode>

使用未提交模式：

1. **设置配置：**
   ```json
   "planning": {
     "commit_docs": false,
     "search_gitignored": true
   }
   ```

2. **在 checkout 中忽略它**（写入未版本化的 Fossil `ignore-glob` 设置；`.gitignore` 对 Fossil 无效）：
   ```bash
   gsd_run vcs ignore-local '.planning/*'
   ```

3. **已存在的跟踪文件：** 如果 `.planning/` 之前被跟踪（相当于 git 的 `git rm --cached`，文件保留在磁盘上）：
   ```bash
   fossil forget .planning
   fossil commit -m "chore: stop tracking planning docs"
   ```

4. **分支合并：** 当使用 `branching_strategy: phase` 或 `milestone` 时，`complete-milestone` 工作流在 `commit_docs: false` 时会先把 `.planning/` 文件从待提交的合并中还原出去，然后才提交合并。

如果使用 wiki 存储（`planning.store: "wiki"`），规划文档本来就不在 checkout 中，以上步骤无需手动执行。

</setup_uncommitted_mode>

<branching_strategy_behavior>

**分支策略：**

| 策略 | 创建分支时机 | 分支范围 | 合并点 |
|----------|---------------------|--------------|-------------|
| `none` | 从不 | N/A | N/A |
| `phase` | `execute-phase` 开始时 | 单个阶段 | 阶段后用户手动合并 |
| `milestone` | 里程碑第一个 `execute-phase` | 整个里程碑 | `complete-milestone` 时 |

**当 `vcs.branching_strategy: "none"`（默认）：**
- 所有工作提交到当前分支
- 标准 GSD 行为
- 在项目默认/受保护分支上，顺序执行器拒绝提交，除非设置 `vcs.allow_default_branch_commits: true`；GSD 会在派发前询问（#6594）

**当 `vcs.branching_strategy: "phase"`：**
- `execute-phase` 在执行前创建/切换到分支
- 分支名来自 `phase_branch_template`（如 `gsd/phase-03-authentication`）
- 所有计划提交到该分支
- 阶段完成后用户手动合并分支
- `complete-milestone` 提供合并所有阶段分支的选项

**当 `vcs.branching_strategy: "milestone"`：**
- 里程碑的第一个 `execute-phase` 创建里程碑分支
- 分支名来自 `milestone_branch_template`（如 `gsd/v1.0-mvp`）
- 里程碑中所有阶段提交到同一分支
- `complete-milestone` 提供将里程碑分支合并到 trunk（默认分支）的选项

**模板变量：**

| 变量 | 可用于 | 描述 |
|----------|--------------|-------------|
| `{phase}` | phase_branch_template | 零填充阶段号（如 "03"） |
| `{slug}` | 两者 | 小写、连字符名称 |
| `{milestone}` | milestone_branch_template | 里程碑版本（如 "v1.0"） |

**检查配置：**

使用 `init execute-phase` 返回所有配置为 JSON：
```bash
INIT=$(gsd_run query init.execute-phase "1")
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
# JSON 输出包含：branching_strategy, phase_branch_template, milestone_branch_template
```

或使用 `state load` 获取配置值：
```bash
INIT=$(gsd_run query state.load)
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
# 从 JSON 解析 branching_strategy, phase_branch_template, milestone_branch_template
```

**分支创建：**

```bash
# 阶段策略
if [ "$BRANCHING_STRATEGY" = "phase" ]; then
  PHASE_SLUG=$(echo "$PHASE_NAME" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9]/-/g' | sed 's/--*/-/g' | sed 's/^-//;s/-$//')
  BRANCH_NAME=$(echo "$PHASE_BRANCH_TEMPLATE" | sed "s/{phase}/$PADDED_PHASE/g" | sed "s/{slug}/$PHASE_SLUG/g")
  fossil branch new "$BRANCH_NAME" current 2>/dev/null; gsd_run vcs update "$BRANCH_NAME"
fi

# 里程碑策略
if [ "$BRANCHING_STRATEGY" = "milestone" ]; then
  MILESTONE_SLUG=$(echo "$MILESTONE_NAME" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9]/-/g' | sed 's/--*/-/g' | sed 's/^-//;s/-$//')
  BRANCH_NAME=$(echo "$MILESTONE_BRANCH_TEMPLATE" | sed "s/{milestone}/$MILESTONE_VERSION/g" | sed "s/{slug}/$MILESTONE_SLUG/g")
  fossil branch new "$BRANCH_NAME" current 2>/dev/null; gsd_run vcs update "$BRANCH_NAME"
fi
```

**complete-milestone 时的合并选项：**

| 选项 | Fossil 命令 | 结果 |
|--------|-------------|--------|
| 合并并关闭（推荐） | `fossil merge --integrate` | 每个分支一个合并签入；分支被关闭 |
| 合并，保持打开 | `fossil merge` | 一个合并签入；分支保持打开 |
| 不合并直接关闭 | `fossil branch close` | 分支被隐藏并冻结；历史保留 |
| 保留分支 | （无） | 后续手动处理 |

Fossil 没有 squash 合并，也从不删除历史：推荐合并并关闭 —— 基础分支为每个分支获得一个合并签入，而分支的完整开发历史保留在仓库中。

**使用场景：**

| 策略 | 最适合 |
|----------|----------|
| `none` | 独立开发、简单项目 |
| `phase` | 每阶段代码审查、细粒度回滚、团队协作 |
| `milestone` | 发布分支、预发布环境、每个版本一次合并 |

</branching_strategy_behavior>

</planning_config>
