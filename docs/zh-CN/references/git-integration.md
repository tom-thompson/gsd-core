<overview>
GSD 框架的 Fossil 版本控制集成（文件沿用历史名称）。GSD 只管理 Fossil 项目：Fossil 没有暂存区（staging index），因此每次提交都要显式列出文件。
</overview>

<core_principle>

**提交结果，而非过程。**

Fossil 时间线（timeline）应该读起来像是发布内容的变更日志，而不是规划活动的日记。
</core_principle>

<commit_points>

| 事件 | 提交? | 原因 |
| ----------------------- | ------- | ------------------------------------------------ |
| BRIEF + ROADMAP 创建 | 是 | 项目初始化 |
| PLAN.md 创建 | 否 | 中间产物 - 与计划完成一起提交 |
| RESEARCH.md 创建 | 否 | 中间产物 |
| DISCOVERY.md 创建 | 否 | 中间产物 |
| **任务完成** | 是 | 原子工作单元（每个任务 1 个提交） |
| **计划完成** | 是 | 元数据提交（SUMMARY + STATE + ROADMAP） |
| 交接创建 | 是 | WIP 状态保留 |

</commit_points>

<vcs_check>

```bash
gsd_run vcs root --raw >/dev/null 2>&1 && echo "FOSSIL_CHECKOUT" || echo "NO_CHECKOUT"
```

如果 NO_CHECKOUT：在项目目录旁创建仓库并在此处打开（`fossil init ../<name>.fossil && fossil open --force ../<name>.fossil`；`/gsd:new-project` 的 Fossil init 一节也介绍了如何用 `fossil import --git` 导入现有 git 项目）。GSD 项目总是有自己的仓库。
</vcs_check>

<commit_formats>

<format name="initialization">
## 项目初始化（brief + roadmap 一起）

```
docs: initialize [project-name] ([N] phases)

[PROJECT.md 中的一句话描述]

Phases:
1. [phase-name]: [goal]
2. [phase-name]: [goal]
3. [phase-name]: [goal]
```

提交内容：

```bash
gsd_run query commit "docs: initialize [project-name] ([N] phases)" --files .planning/
```

</format>

<format name="task-completion">
## 任务完成（计划执行期间）

每个任务在完成后立即获得自己的提交。

> **并行代理：** 作为并行执行器运行时（由 execute-phase 派生），在你自己的 checkout 中用
> `gsd_run vcs commit` 正常提交——让提交前钩子运行；默认绝不绕过它们（#2924）。钩子应在引入变更的提交上触发；
> 静默绕过违反项目 CLAUDE.md 的指导。如果项目通过 `workflow.worktree_skip_hooks=true` 明确选择退出
> （用 `gsd_run query config-get workflow.worktree_skip_hooks --raw --default false` 读取），
> 则向 `gsd_run vcs commit` 和 `gsd_run vcs commit-merge` 传递 `--no-verify`；否则钩子正常运行。

```
{type}({phase}-{plan}): {task-name}

- [关键变更 1]
- [关键变更 2]
- [关键变更 3]
```

**提交类型：**
- `feat` - 新功能/功能
- `fix` - Bug 修复
- `test` - 仅测试（TDD RED 阶段）
- `refactor` - 代码清理（TDD REFACTOR 阶段）
- `perf` - 性能改进
- `chore` - 依赖、配置、工具

**示例：**

```bash
# 标准任务（--add-new 先把新文件纳入版本控制）
gsd_run vcs commit --files src/api/auth.ts,src/types/user.ts --add-new --user clanker --message "feat(08-02): create user registration endpoint

- POST /auth/register validates email and password
- Checks for duplicate users
- Returns JWT token on success
"

# TDD 任务 - RED 阶段
gsd_run vcs commit --files src/__tests__/jwt.test.ts --add-new --user clanker --message "test(07-02): add failing test for JWT generation

- Tests token contains user ID claim
- Tests token expires in 1 hour
- Tests signature verification
"

# TDD 任务 - GREEN 阶段
gsd_run vcs commit --files src/utils/jwt.ts --user clanker --message "feat(07-02): implement JWT generation

- Uses jose library for signing
- Includes user ID and expiry claims
- Signs with HS256 algorithm
"
```

</format>

<format name="plan-completion">
## 计划完成（所有任务完成后）

所有任务提交后，最后一个元数据提交捕获计划完成。

```
docs({phase}-{plan}): complete [plan-name] plan

Tasks completed: [N]/[N]
- [Task 1 name]
- [Task 2 name]
- [Task 3 name]

SUMMARY: .planning/phases/XX-name/{phase}-{plan}-SUMMARY.md
```

提交内容：

```bash
PLANNING_ROOT=$(gsd_run query planning.inspect ${GSD_WS:+--ws=${GSD_WS##* }} --pick generated_from.planning_root)
: "${PLANNING_ROOT:?}"
gsd_run query commit "docs({phase}-{plan}): complete [plan-name] plan" --files "${PLANNING_ROOT}/phases/XX-name/{phase}-{plan}-PLAN.md" "${PLANNING_ROOT}/phases/XX-name/{phase}-{plan}-SUMMARY.md" "${PLANNING_ROOT}/STATE.md" "${PLANNING_ROOT}/ROADMAP.md"
```

**注意：** 代码文件不包含 - 已按任务提交。

</format>

<format name="handoff">
## 交接（暂停）

```
docs(pause): [phase-name] paused at task [X]/[Y]

Current: [task name]
[如果阻塞:] Blocked: [reason]
```

提交内容：

```bash
gsd_run query commit "docs(pause): [phase-name] paused at task [X]/[Y]" --files .planning/
```

</format>
</commit_formats>

<example_log>

**旧方法（每个计划提交）：**
```
a7f2d1 feat(checkout): Stripe payments with webhook verification
3e9c4b feat(products): catalog with search, filters, and pagination
8a1b2c feat(auth): JWT with refresh rotation using jose
5c3d7e feat(foundation): Next.js 15 + Prisma + Tailwind scaffold
2f4a8d docs: initialize ecommerce-app (5 phases)
```

**新方法（每个任务提交）：**
```
# Phase 04 - Checkout
1a2b3c docs(04-01): complete checkout flow plan
4d5e6f feat(04-01): add webhook signature verification
7g8h9i feat(04-01): implement payment session creation
0j1k2l feat(04-01): create checkout page component

# Phase 03 - Products
3m4n5o docs(03-02): complete product listing plan
6p7q8r feat(03-02): add pagination controls
9s0t1u feat(03-02): implement search and filters
2v3w4x feat(03-01): create product catalog schema

# Phase 02 - Auth
5y6z7a docs(02-02): complete token refresh plan
8b9c0d feat(02-02): implement refresh token rotation
1e2f3g test(02-02): add failing test for token refresh
4h5i6j docs(02-01): complete JWT setup plan
7k8l9m feat(02-01): add JWT generation and validation
0n1o2p chore(02-01): install jose library

# Phase 01 - Foundation
3q4r5s docs(01-01): complete scaffold plan
6t7u8v feat(01-01): configure Tailwind and globals
9w0x1y feat(01-01): set up Prisma with database
2z3a4b feat(01-01): create Next.js 15 project

# Initialization
5c6d7e docs: initialize ecommerce-app (5 phases)
```

每个计划产生 2-4 个签入（check-in，任务 + 元数据）。清晰、细粒度、可 bisect。

</example_log>

<anti_patterns>

**仍不要提交（中间产物）：**
- PLAN.md 创建（与计划完成一起提交）
- RESEARCH.md（中间产物）
- DISCOVERY.md（中间产物）
- 小的规划调整
- "Fixed typo in roadmap"

**要提交（结果）：**
- 每个任务完成（feat/fix/test/refactor）
- 计划完成元数据（docs）
- 项目初始化（docs）

**关键原则：** 提交可工作的代码和已发布的结果，而非规划过程。

</anti_patterns>

<commit_strategy_rationale>

## 为什么使用每任务提交？

**AI 上下文工程：**
- Fossil 历史成为未来 Claude 会话的主要上下文源
- `gsd_run vcs log --limit 200 --raw | grep -F "({phase}-{plan})"` 显示计划的所有工作
- `fossil diff --checkin <hash>` 显示每个任务的确切变更
- 减少对解析 SUMMARY.md 的依赖 = 更多上下文用于实际工作

**失败恢复：**
- 任务 1 已提交 ✅，任务 2 失败 ❌
- 下次会话中的 Claude：看到任务 1 完成，可以重试任务 2
- 任务 1 的提交是继续工作的已知良好起点

**调试：**
- `fossil bisect` 找到确切的失败任务，而不仅仅是失败计划
- `fossil blame` 将行追溯到特定任务上下文
- 每个签入独立可回滚（`fossil merge --backout`，与 `/gsd:undo` 的做法相同）

**可观察性：**
- 独立开发者 + Claude 工作流受益于细粒度归因
- 原子签入是版本控制最佳实践
- 当消费者是 Claude 而非人类时，"提交噪音"无关紧要

</commit_strategy_rationale>

<sub_repos_support>

## 多仓库工作区支持（sub_repos）

对于包含多个独立 Fossil 仓库的工作区（例如 `backend/`、`frontend/`、`shared/`），GSD 会把提交分别路由到各个仓库。

### 配置

在 `.planning/config.json` 中，把子仓库目录列在 `planning.sub_repos` 下：

```json
{
  "planning": {
    "commit_docs": false,
    "sub_repos": ["backend", "frontend", "shared"]
  }
}
```

设置 `commit_docs: false`，让规划文档保留在本地，不提交到任何子仓库。

### 工作原理

1. **自动检测：** 在 `/gsd:new-project` 期间，作为独立 Fossil checkout 根目录（`.fslckout` / `_FOSSIL_`）的目录会被检测出来并供选择为子仓库。之后每次运行时，`loadConfig` 会把 `sub_repos` 列表与文件系统自动同步——添加新建的仓库、移除已删除的仓库。这意味着仓库在磁盘上变化时，`config.json` 可能会被自动改写。
2. **文件分组：** 代码文件按其子仓库前缀分组（例如 `backend/src/api/users.ts` 属于 `backend/` 仓库）。
3. **独立提交：** 每个子仓库通过 `gsd_run commit-to-subrepo` 获得自己的原子提交。提交前，文件路径会转换为相对于子仓库根目录的路径。
4. **规划保留在本地：** `.planning/` 目录不会被提交；它充当跨仓库协调的角色。

### 提交路由

配置了 `sub_repos` 时，用 `commit-to-subrepo` 代替标准的 `commit` 命令：

```bash
gsd_run query commit-to-subrepo "feat(02-01): add user API" \
  --files backend/src/api/users.ts backend/src/types/user.ts frontend/src/components/UserForm.tsx
```

这会在 `backend/` 仓库中提交 `src/api/users.ts` 和 `src/types/user.ts`，并在 `frontend/` 仓库中提交 `src/components/UserForm.tsx`，各自独立、使用相同的提交信息。

不匹配任何已配置子仓库的文件会被报告为未匹配。

### 跨子仓库的里程碑标签

GSD 里程碑版本命名的是 `.planning/` 中的计划工作，而不是任何仓库的发布版本。当 `vcs.repo_tagging: "per_repo"` 且 `sub_repos` 非空时，`/gsd:complete-milestone` 会为每个仓库记录一条发布映射条目（状态、发布、引用、环境、标签选择），而不是在当前目录创建单个 `v[X.Y]` 标签：

1. `gsd_run query milestone release-tags --map <tags.json> --dry-run` 在写入任何内容之前检查每个请求的标签（仓库列在 `sub_repos` 中、引用可解析、标签名有效、没有指向其他签入的同名标签）。
2. 经过一次汇总确认后，`gsd_run query milestone release-tags --map <tags.json>` 以各目标仓库为工作目录创建标签。重复运行同一映射是幂等的（`already_tagged`）。
3. `milestone complete <version> --release-map <file>` 按记录值归档该映射。
4. 默认不推送任何内容。每个仓库的推送都有单独的确认，注明仓库及其远程（Fossil 推送会发送所有未同步的制品，而不只是一个标签）。

当 `vcs.create_tag: false` 时，仍会记录映射，但不创建标签。参见 [如何为多仓库里程碑打标签](../../how-to/tag-a-multi-repo-milestone.md)。

</sub_repos_support>