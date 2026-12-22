# GSD 설정 레퍼런스

> 전체 설정 스키마, 워크플로우 토글, 모델 프로필, Fossil 브랜칭(`vcs.*`), 플래닝 저장소, 티켓 옵션입니다. 기능에 대한 맥락은 [Feature Reference](FEATURES.md)를 참조하세요.

---

## 설정 파일

GSD는 프로젝트 설정을 `.planning/config.json`에 저장합니다. `/gsd-new-project` 실행 시 생성되며 `/gsd-settings`를 통해 업데이트할 수 있습니다.

### 전체 스키마

```json
{
  "mode": "interactive",
  "granularity": "standard",
  "model_profile": "balanced",
  "model_overrides": {},
  "planning": {
    "commit_docs": true,
    "search_gitignored": false
  },
  "workflow": {
    "research": true,
    "plan_check": true,
    "verifier": true,
    "auto_advance": false,
    "nyquist_validation": true,
    "ui_phase": true,
    "ui_safety_gate": true,
    "node_repair": true,
    "node_repair_budget": 2,
    "research_before_questions": false,
    "discuss_mode": "discuss",
    "skip_discuss": false,
    "text_mode": false,
    "use_worktrees": true
  },
  "hooks": {
    "context_warnings": true,
    "workflow_guard": false
  },
  "parallelization": {
    "enabled": true,
    "plan_level": true,
    "task_level": false,
    "skip_checkpoints": true,
    "max_concurrent_agents": 3,
    "min_plans_for_parallel": 2
  },
  "vcs": {
    "branching_strategy": "none",
    "create_tag": true,
    "repo_tagging": "single",
    "phase_branch_template": "gsd/phase-{phase}-{slug}",
    "milestone_branch_template": "gsd/{milestone}-{slug}",
    "quick_branch_template": null
  },
  "gates": {
    "execute_next_plan": true,
    "confirm_transition": true,
    "confirm_milestone_scope": true
  }
}
```

---

## 핵심 설정

| 설정 | 타입 | 옵션 | 기본값 | 설명 |
|------|------|------|--------|------|
| `mode` | enum | `interactive`, `yolo` | `interactive` | `yolo`는 결정을 자동 승인하고 `interactive`는 각 단계에서 확인을 요청합니다. |
| `granularity` | enum | `coarse`, `standard`, `fine` | `standard` | 단계 수를 조절합니다. `coarse` (2~4), `standard` (4~6), `fine` (6~10) |
| `model_profile` | enum | `quality`, `balanced`, `budget`, `inherit` | `balanced` | 각 에이전트의 모델 티어입니다. ([Model Profiles](#model-profiles) 참조) |

> **참고:** `granularity`는 v1.22.3에서 `depth`에서 이름이 변경되었습니다. 기존 설정은 자동으로 마이그레이션됩니다.

---

## 워크플로우 토글

모든 워크플로우 토글은 **키가 없으면 활성화** 패턴을 따릅니다. 설정에서 키가 없으면 기본값은 `true`입니다.

| 설정 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `workflow.research` | boolean | `true` | 각 단계 플래닝 전 도메인 조사 |
| `workflow.plan_check` | boolean | `true` | 플랜 검증 루프 (최대 3회 반복) |
| `workflow.verifier` | boolean | `true` | 실행 후 단계 목표 대비 검증 |
| `workflow.auto_advance` | boolean | `false` | discuss → plan → execute를 중단 없이 자동으로 연결 |
| `workflow.nyquist_validation` | boolean | `true` | plan 단계 리서치 중 테스트 커버리지 매핑 |
| `workflow.ui_phase` | boolean | `true` | 프론트엔드 단계를 위한 UI 디자인 계약서 생성 |
| `workflow.ui_safety_gate` | boolean | `true` | plan 단계에서 프론트엔드 단계에 대해 /gsd-ui-phase 실행 여부 확인 |
| `workflow.node_repair` | boolean | `true` | 검증 실패 시 자율적 태스크 복구 |
| `workflow.node_repair_budget` | number | `2` | 실패한 태스크당 최대 복구 시도 횟수 |
| `workflow.research_before_questions` | boolean | `false` | 토론 질문 후가 아닌 전에 리서치 실행 |
| `workflow.use_worktrees` | boolean | `true` | `false`이면 병렬 executor의 별도 Fossil 체크아웃 격리를 비활성화하고 순차 실행 (키 이름은 역사적 이름 유지, v1.31) |
| `workflow.discuss_mode` | string | `'discuss'` | `/gsd-discuss-phase`의 컨텍스트 수집 방식을 제어합니다. `'discuss'` (기본값)는 질문을 하나씩 합니다. `'assumptions'`는 코드베이스를 먼저 읽고 신뢰도 수준이 있는 구조화된 가정을 생성하여 틀린 부분만 수정하도록 요청합니다. v1.28에서 추가 |
| `workflow.skip_discuss` | boolean | `false` | `true`로 설정하면 `/gsd-autonomous`가 discuss 단계를 완전히 건너뛰고 ROADMAP 단계 목표로부터 최소한의 CONTEXT.md를 작성합니다. 개발자 선호사항이 PROJECT.md/REQUIREMENTS.md에 모두 캡처된 프로젝트에 유용합니다. v1.28에서 추가 |
| `workflow.text_mode` | boolean | `false` | AskUserQuestion TUI 메뉴를 일반 텍스트 번호 목록으로 대체합니다. TUI 메뉴가 렌더링되지 않는 Claude Code 원격 세션 (`/rc` 모드)에 필요합니다. discuss 단계에서 `--text` 플래그로 세션별 설정도 가능합니다. v1.28에서 추가 |
| `planner.stall_detection_enabled` | boolean | `true` | 표준 플래너, 청크형 개요/플랜별 플래너, 플랜 검사기, 수정 플래너의 제한된 정지 감지를 제어합니다. `gsd config-set planner.stall_detection_enabled false`로 설정하면 watchdog 폴링을 건너뛰고 각 에이전트를 런타임 네이티브 완료 메커니즘으로 기다립니다. **경고:** `false`는 런타임이 완료 전달을 잃을 때의 제한된 복구를 포기합니다. 기존 파일 시스템 폴백을 사용하려면 중단해야 할 수 있습니다. |

### 권장 프리셋

| 시나리오 | mode | granularity | profile | research | plan_check | verifier |
|---------|------|-------------|---------|----------|------------|----------|
| 프로토타이핑 | `yolo` | `coarse` | `budget` | `false` | `false` | `false` |
| 일반 개발 | `interactive` | `standard` | `balanced` | `true` | `true` | `true` |
| 프로덕션 릴리스 | `interactive` | `fine` | `quality` | `true` | `true` | `true` |

---

## 플래닝 설정

| 설정 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `planning.commit_docs` | boolean | `true` | `.planning/` 파일을 Fossil 저장소에 커밋할지 여부 (`planning.store: "files"`일 때 의미 있음) |
| `planning.pr_strict` | boolean | `false` | 폐지됨: 폐지된 pr-branch 명령의 필터 모드였으며 Fossil 포팅과 함께 제거되었습니다. 이 키를 읽는 명령은 없습니다 |
| `planning.search_gitignored` | boolean | `false` | 광범위한 검색에 `--no-ignore`를 추가하여 `.planning/`을 포함 (키 이름은 역사적 이름 유지) |
| `planning.store` | string | 미설정 | `"wiki"`: 계획 문서는 Fossil 위키(`GSD/<path>` 페이지, `GSD/Index`는 생성된 목차)에 저장되고, `.planning/`은 `gsd-tools planning pull\|push`와 `gsd-planning-wiki-sync` 훅으로 동기화되는 로컬 미러(ignore-glob으로 제외, 커밋되지 않음)입니다. `"files"`: `.planning/` 파일이 원본입니다. 미설정: `planning pull` 또는 `planning import`가 미러 인덱스(`.planning/.wiki-index.json`)를 만들었으면 wiki, 아니면 files. 새 Fossil 프로젝트는 `"wiki"`로 설정되고, 기존 프로젝트는 `gsd-tools planning import`로 전환합니다. `config.json`, 머신 로컬 상태(잠금, 세션, 클레임), 캐시(graphs, intel 등)는 항상 로컬에 남습니다 |

### 자동 감지

`.planning/`이 체크아웃의 Fossil `ignore-glob`에 해당하면 config.json 설정과 무관하게 `commit_docs`가 자동으로 `false`로 설정됩니다(건너뛴 사유는 역사적 이름 `skipped_gitignored` 유지). 이는 커밋 오류를 방지합니다. `.gitignore`는 Fossil에서 효과가 없습니다.

---

## 티켓 설정

Fossil 티켓은 버전이 지정된 GSD 스키마를 따릅니다(`/gsd-tickets`로 확인·적용). 티켓은 상태와 담당을, 위키 페이지는 내용을 소유합니다.

| 설정 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `tickets.agent_assignee` | string | `clanker` | 에이전트의 담당자/작업 큐로 쓰이는 Fossil 사용자 (`tickets apply`가 생성). 에이전트 커밋은 `--user-override clanker`로 기록됨 |
| `tickets.extra_assignees` | string[] | `[]` | Fossil 사용자 목록 외에 담당자 목록에 추가할 이름 (스키마 적용 시 반영) |
| `tickets.external_categories` | string[] | `["bug", "chore", "ops", "support", "research"]` | 외부 범위(`gsd_scope: external`) 티켓의 `gsd_category` 값 |
| `tickets.auto_create` | string[] | `["phase", "plan", "uat-gap", "todo", "backlog"]` | GSD가 자동으로 티켓을 만드는 항목 종류 |
| `tickets.schema_version` | number | 미설정 | `tickets apply`/`migrate`가 기록하는 적용된 스키마 버전 (직접 편집하지 마세요) |

---

## 훅 설정

| 설정 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `hooks.context_warnings` | boolean | `true` | context monitor 훅을 통해 컨텍스트 윈도우 사용 경고 표시 |
| `hooks.workflow_guard` | boolean | `false` | GSD 워크플로우 컨텍스트 밖에서 파일 편집이 발생할 때 경고 ((`/gsd-quick` 또는 `/gsd-fast` 사용 권고)) |

프롬프트 주입 방지 훅 (`gsd-prompt-guard.js`)은 항상 활성화되며 비활성화할 수 없습니다. 워크플로우 토글이 아닌 보안 기능입니다.

### 플래닝 비공개 설정

`planning.store: "wiki"`(새 Fossil 프로젝트의 기본값)이면 계획 문서는 Fossil 위키에 있고 `.planning/`은 ignore-glob으로 제외된 로컬 미러이므로, 체크아웃에 커밋되지 않습니다. 별도 설정이 필요 없습니다.

`planning.store: "files"`에서 플래닝 아티팩트를 Fossil 저장소에서 제외하려면 다음과 같이 설정합니다.

1. `planning.commit_docs: false` 및 `planning.search_gitignored: true` 설정
2. `.planning/`을 Fossil ignore-glob에 추가: `gsd-tools vcs ignore-local '.planning/*'` (버전 관리되지 않는 `fossil settings ignore-glob`), 또는 버전 관리되는 `.fossil-settings/ignore-glob`에 추가
3. 이미 추적 중인 경우: `fossil forget .planning/ && fossil commit -m "chore: stop tracking planning docs"` (git의 `git rm --cached`에 해당. 파일은 디스크에 남음)

---

## 병렬화 설정

| 설정 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `parallelization.enabled` | boolean | `true` | 독립적인 플랜을 동시에 실행 |
| `parallelization.plan_level` | boolean | `true` | 플랜 수준에서 병렬화 |
| `parallelization.task_level` | boolean | `false` | 플랜 내 태스크를 병렬화 |
| `parallelization.skip_checkpoints` | boolean | `true` | 병렬 실행 중 체크포인트 건너뜀 |
| `parallelization.max_concurrent_agents` | number | `3` | 동시 실행 가능한 최대 에이전트 수 |
| `parallelization.min_plans_for_parallel` | number | `2` | 병렬 실행을 시작하기 위한 최소 플랜 수 |

> **Before-commit 훅과 병렬 실행:** 병렬 executor 에이전트는 같은 저장소 파일의 별도 Fossil 체크아웃에서 작업하며 기본적으로 커밋마다 훅을 실행합니다. `workflow.worktree_skip_hooks: true`로 옵트아웃하면 executor는 빌드 잠금 경합(예: Rust 프로젝트의 cargo lock 충돌)을 피하기 위해 `--no-verify`로 커밋하고, 오케스트레이터가 각 wave 완료 후 메인 체크아웃에서 훅을 한 번 검증합니다. STATE.md 쓰기는 동시 쓰기 충돌을 방지하기 위해 파일 수준 잠금으로 보호됩니다.

---

## VCS 브랜칭 (Fossil)

> **`git.*` → `vcs.*` 자동 마이그레이션:** 이전의 `git.*` 섹션은 이제 `vcs.*`입니다. 설정을 처음 불러올 때 각 `git.<key>`가 `vcs.<key>`로 자동 이동하며, `vcs` 아래에 이미 설정된 키가 우선합니다. 기본 브랜치는 Fossil의 `main-branch` 설정(보통 `trunk`)입니다.

| 설정 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `vcs.branching_strategy` | enum | `none` | `none`, `phase`, 또는 `milestone` |
| `vcs.base_branch` | string | (자동 감지) | 단계/마일스톤 브랜치가 생성되고 다시 병합되는 통합 브랜치. 미설정 시 Fossil `main-branch` 설정(보통 `trunk`) |
| `vcs.protected_branches` | 비어 있지 않은 문자열 배열 | (없음) | 해석된 기본 브랜치와 함께 보호 브랜치 경고를 일으킬 추가 공유 브랜치 |
| `vcs.allow_default_branch_commits` | boolean | `false` | `true`이면 실행기의 커밋 전 가드가 기본 브랜치에서의 커밋을 더 이상 거부하지 않음(#3819). `vcs.protected_branches`에 명시한 이름은 계속 보호됨 |
| `vcs.commit_timeout_ms` | integer (ms), 1–3600000 | `30000` | 훅을 실행하는 각 `fossil commit`의 타임아웃. before-commit 훅이 30초 넘게 걸리는 경우 늘리세요. 시간 초과 시 커밋이 종료됨 |
| `vcs.create_tag` | boolean | `true` | 마일스톤 완료 시 Fossil 태그(`v[X.Y]`, `fossil tag add`)를 생성합니다. 자체 릴리스 흐름이 있는 프로젝트에서는 `false`로 설정하세요 |
| `vcs.repo_tagging` | enum | `single` | 마일스톤 태깅 모드(#5706): `single` 또는 `per_repo`. `single`은 기존 동작입니다. `per_repo`는 멀티 레포지토리 프로젝트가 설정된 레포지토리마다 하나의 릴리스를 기록하도록 합니다(아래 "레포지토리별 릴리스 매핑" 절 참조). `vcs.create_tag`와는 독립적이며, `per_repo`에서 `vcs.create_tag: false`이면 맵을 기록하되 태그는 생성하지 않습니다. 직접 편집한 `config.json`의 잘못된 값은 `single`로 읽습니다 |
| `vcs.phase_branch_template` | string | `gsd/phase-{phase}-{slug}` | phase 전략의 브랜치 이름 템플릿 |
| `vcs.milestone_branch_template` | string | `gsd/{milestone}-{slug}` | milestone 전략의 브랜치 이름 템플릿 |
| `vcs.quick_branch_template` | string 또는 null | `null` | `/gsd-quick` 태스크를 위한 선택적 브랜치 이름 템플릿 |

### 레포지토리별 릴리스 매핑

멀티 레포지토리 프로젝트는 마일스톤마다 각 레포지토리가 실제로 어떤 릴리스를 배포했는지 기록할 수 있습니다. 이 기록이 릴리스 맵(release map)이며, `milestone complete <version> --release-map <file>`에 전달하는 JSON 배열로, 기록된 값 그대로 아카이브됩니다. `vcs.repo_tagging`이 태깅 모드를 선택하며, `init complete-milestone`은 이를 `repo_tagging`으로 `sub_repos`(설정된 레포지토리, 비어 있을 수 있음)와 함께 노출합니다.

릴리스 맵의 각 항목에는 다음 필드가 있습니다:

| 필드 | 타입 | 설명 |
|------|------|------|
| `repo` | string | 레포지토리 이름. 필수이며 공백일 수 없고 맵 안에서 고유해야 합니다. 데이터로 취급되며 경로로는 절대 취급되지 않습니다 |
| `release` | string 또는 null | 해당 레포지토리의 릴리스 버전 또는 태그 |
| `reference` | string 또는 null | 커밋 SHA 또는 풀 리퀘스트 참조 |
| `environment` | string 또는 null | 대상 환경, 자유 텍스트(예: `production`, `development`, `npm`) |
| `status` | enum | 필수. 릴리스 맵 상태: `released`, `deployed`, `unreleased` |
| `tag` | enum | 필수. 릴리스 맵 태그 상태: `created`, `already_tagged`, `skipped`, `none` |

문자열 필드는 각각 200자, 맵은 256개 항목으로 제한됩니다. 알 수 없는 필드는 거부됩니다. 항목은 기록된 그대로 아카이브되며 `planning.sub_repos`로 걸러지지 않으므로, 건너뛰었거나 릴리스되지 않았거나 더 이상 설정에 없는 레포지토리도 맵에 남습니다. 아카이브는 원본 값을 `.planning/milestones/<version>-RELEASE-MAP.json`(`{ "version", "entries" }`)에 보관하고, MILESTONES.md 항목에는 값을 markdown용으로 이스케이프한 **Release mapping:** 표가 추가됩니다. 맵 없이 아카이브된 마일스톤은 영향을 받지 않습니다.

GSD 마일스톤 버전은 `.planning/`의 계획된 작업을 가리키는 이름이며, 어느 레포지토리의 릴리스 버전과도 다를 수 있고, 레포지토리들이 하나의 버전 체계를 공유할 필요도 없습니다. `vcs.repo_tagging: per_repo`이고 `sub_repos`가 비어 있지 않으면, `/gsd-complete-milestone`은 맵을 수집하고, 요청된 모든 태그를 하나라도 생성하기 전에 검사하며, 태그를 생성(`milestone release-tags`)하고 맵을 아카이브한 뒤, 태그를 푸시하기 전에 레포지토리마다 별도의 질문(레포지토리와 해당 리모트를 명시)을 합니다. 기본적으로 아무것도 푸시되지 않습니다. [멀티 레포지토리 마일스톤에 태그 지정하기](../how-to/tag-a-multi-repo-milestone.md)를 참조하세요.

### 전략 비교

| 전략 | 브랜치 생성 | 범위 | 병합 시점 | 적합한 경우 |
|------|------------|------|----------|------------|
| `none` | 없음 | 해당 없음 | 해당 없음 | 개인 개발, 단순 프로젝트 |
| `phase` | `execute-phase` 시작 시 | 단일 단계 | 단계 완료 후 사용자가 병합 | 단계별 코드 리뷰, 세밀한 롤백 |
| `milestone` | 첫 번째 `execute-phase` 시 | milestone 내 모든 단계 | `complete-milestone` 시 | 릴리스 브랜치, 버전별 리뷰 |

### 템플릿 변수

| 변수 | 사용 가능한 템플릿 | 예시 |
|------|------------------|------|
| `{phase}` | `phase_branch_template` | `03` (0 패딩) |
| `{slug}` | 두 템플릿 모두 | `user-authentication` (소문자, 하이픈) |
| `{milestone}` | `milestone_branch_template` | `v1.0` |
| `{num}` / `{quick}` | `quick_branch_template` | `260317-abc` (quick 태스크 ID) |

quick 태스크 브랜칭 예시:

```json
"vcs": {
  "quick_branch_template": "gsd/quick-{num}-{slug}"
}
```

### Milestone 완료 시 병합 옵션

Fossil에는 squash 병합이 없고 브랜치를 삭제하지 않습니다. 병합은 항상 병합 체크인으로 기록되며, 브랜치는 삭제 대신 닫힙니다.

| 옵션 | 동작 | 결과 |
|------|-----------|------|
| Merge and close (권장) | `fossil merge` + 병합 체크인, 브랜치 닫기 | 병합 체크인 하나, 개별 체크인은 이력에 보존 |
| Merge, keep open | `fossil merge` + 병합 체크인 | 브랜치는 열린 채로 유지 |
| Close without merging | 브랜치 닫기 | 작업은 병합되지 않음(체크인은 저장소에 남음) |
| Keep branches | (없음) | 나중에 수동으로 처리 |

`commit_docs`가 `false`이면 두 병합 옵션 모두 커밋 전에 보류 중인 병합에서 `.planning/`을 되돌립니다.

---

## Gate 설정

워크플로우 중 확인 프롬프트를 제어합니다. 각 게이트는 `mode: "interactive"`일 때만 적용됩니다 —
`"yolo"`는 이 설정과 관계없이 항상 자동 승인합니다(세 번째 `"custom"` 모드는 존재하지 않습니다).
특정 확인만 건너뛰려면 해당 게이트를 `false`로 설정하세요.

| 설정 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `gates.execute_next_plan` | boolean | `true` | 다음 플랜 실행 전 확인 (`execute-plan.md`) |
| `gates.confirm_transition` | boolean | `true` | 단계 전환 확인 (`transition.md`) |
| `gates.confirm_milestone_scope` | boolean | `true` | 출시 전 milestone 범위 확인 (`complete-milestone.md`) |

---

## 보안 설정 (v1.31)

| 설정 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `security_enforcement` | boolean | `true` | 위협 모델 보안 검증 활성화 |
| `security_asvs_level` | number (1-3) | `1` | OWASP ASVS 검증 레벨 |
| `security_block_on` | string | `"high"` | 페이즈 진행을 차단하는 최소 심각도 |

---

## 응답 언어 설정 (v1.32)

| 설정 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `response_language` | string | (없음) | 에이전트 응답의 언어 코드 (예: `"pt"`, `"ko"`, `"ja"`) |

`response_language`가 설정되면 모든 페이즈와 스폰된 에이전트에서 일관된 언어 출력을 보장합니다.

---

## 훅 설정

| 설정 | 타입 | 기본값 | 설명 |
|------|------|--------|------|
| `hooks.context_warnings` | boolean | `true` | 세션 중 컨텍스트 윈도우 사용 경고 표시 |

---

## 모델 프로필

### 프로필 정의

| 에이전트 | `quality` | `balanced` | `budget` | `inherit` |
|---------|-----------|------------|----------|-----------|
| gsd-planner | Opus | Opus | Sonnet | Inherit |
| gsd-roadmapper | Opus | Sonnet | Sonnet | Inherit |
| gsd-executor | Opus | Sonnet | Sonnet | Inherit |
| gsd-phase-researcher | Opus | Sonnet | Haiku | Inherit |
| gsd-project-researcher | Opus | Sonnet | Haiku | Inherit |
| gsd-research-synthesizer | Sonnet | Sonnet | Haiku | Inherit |
| gsd-debugger | Opus | Sonnet | Sonnet | Inherit |
| gsd-codebase-mapper | Sonnet | Haiku | Haiku | Inherit |
| gsd-verifier | Sonnet | Sonnet | Haiku | Inherit |
| gsd-plan-checker | Sonnet | Sonnet | Haiku | Inherit |
| gsd-integration-checker | Sonnet | Sonnet | Haiku | Inherit |
| gsd-nyquist-auditor | Sonnet | Sonnet | Haiku | Inherit |

### 에이전트별 재정의

전체 프로필을 변경하지 않고 특정 에이전트만 재정의할 수 있습니다.

```json
{
  "model_profile": "balanced",
  "model_overrides": {
    "gsd-executor": "opus",
    "gsd-planner": "haiku"
  }
}
```

유효한 재정의 값: `opus`, `sonnet`, `haiku`, `inherit`, 또는 완전히 정규화된 모델 ID (예: `"openai/o3"`, `"google/gemini-2.5-pro"`).

### 비 Claude 런타임 (Codex, OpenCode, Antigravity CLI, Kilo)

비 Claude 런타임에 GSD를 설치하면 인스톨러가 자동으로 `~/.gsd/defaults.json`에 `resolve_model_ids: "omit"`을 설정합니다. 이로 인해 GSD는 모든 에이전트에 빈 model 파라미터를 반환하며 각 에이전트는 런타임에 설정된 모델을 사용합니다. 기본 사용 시 추가 설정은 필요하지 않습니다.

에이전트마다 다른 모델을 사용하려면 런타임이 인식하는 완전히 정규화된 모델 ID로 `model_overrides`를 사용합니다.

```json
{
  "resolve_model_ids": "omit",
  "model_overrides": {
    "gsd-planner": "o3",
    "gsd-executor": "o4-mini",
    "gsd-debugger": "o3",
    "gsd-codebase-mapper": "o4-mini"
  }
}
```

의도는 Claude 프로필 티어와 동일합니다. 추론 품질이 가장 중요한 플래닝과 디버깅에는 더 강력한 모델을 사용하고 플랜에 추론이 이미 포함된 실행과 매핑에는 저렴한 모델을 사용합니다.

**접근 방식 선택 기준.**

| 시나리오 | 설정 | 효과 |
|---------|------|------|
| 비 Claude 런타임, 단일 모델 | `resolve_model_ids: "omit"` (인스톨러 기본값) | 모든 에이전트가 런타임 기본 모델 사용 |
| 비 Claude 런타임, 계층형 모델 | `resolve_model_ids: "omit"` + `model_overrides` | 지정된 에이전트는 특정 모델 사용, 나머지는 런타임 기본값 사용 |
| Claude Code + OpenRouter/로컬 프로바이더 | `model_profile: "inherit"` | 모든 에이전트가 세션 모델을 따름 |
| Claude Code + OpenRouter, 계층형 | `model_profile: "inherit"` + `model_overrides` | 지정된 에이전트는 특정 모델 사용, 나머지는 상속 |

**`resolve_model_ids` 값.**

| 값 | 동작 | 사용 시점 |
|----|------|----------|
| `false` (기본값) | Claude 별칭 반환 (`opus`, `sonnet`, `haiku`) | 네이티브 Anthropic API를 사용하는 Claude Code |
| `true` | 별칭을 전체 Claude 모델 ID로 매핑 (`claude-opus-4-8`) | 전체 ID가 필요한 API를 사용하는 Claude Code |
| `"omit"` | 빈 문자열 반환 (런타임이 기본값 선택) | 비 Claude 런타임 (Codex, OpenCode, Antigravity CLI, Kilo) |

### 프로필 철학

| 프로필 | 철학 | 사용 시점 |
|--------|------|----------|
| `quality` | 모든 의사결정에 Opus, 검증에 Sonnet | 할당량 여유가 있을 때, 중요한 아키텍처 작업 |
| `balanced` | 플래닝에만 Opus, 나머지는 Sonnet | 일반 개발 (기본값) |
| `budget` | 코드 작성에 Sonnet, 리서치/검증에 Haiku | 대용량 작업, 덜 중요한 단계 |
| `inherit` | 모든 에이전트가 현재 세션 모델 사용 | 동적 모델 전환, **비 Anthropic 프로바이더** (OpenRouter, 로컬 모델) |

---

## 환경 변수

| 변수 | 용도 |
|------|------|
| `CLAUDE_CONFIG_DIR` | 기본 설정 디렉토리 재정의 (`~/.claude/`) |
| `GEMINI_API_KEY` | context monitor가 훅 이벤트 이름을 전환하기 위해 감지 |
| `WSL_DISTRO_NAME` | 인스톨러가 WSL 경로 처리를 위해 감지 |
| `GSD_SKIP_SCHEMA_CHECK` | 스키마 드리프트 감지 바이패스 (v1.31) |

---

## 전역 기본값

향후 프로젝트를 위한 전역 기본값으로 설정을 저장할 수 있습니다.

**위치:** `~/.gsd/defaults.json`

`/gsd-new-project`가 새 `config.json`을 생성할 때 전역 기본값을 읽어 초기 설정으로 병합합니다. 프로젝트별 설정은 항상 전역 설정보다 우선합니다.
