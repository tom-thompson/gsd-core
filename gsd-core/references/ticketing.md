# GSD ticketing guidelines (Fossil)

GSD projects keep all work tracking in the repository's Fossil tickets, under one standard, versioned schema. That covers GSD work and work outside GSD, and work assigned to people and to the agent. Every report reads from the same place.

## Who owns what

- **Tickets own status and assignment.** STATE, progress and the agent's work queue read status from tickets.
- **Wiki pages own content.** PLAN, SUMMARY, VERIFICATION and the other planning documents live in the wiki (`GSD/...` pages). A ticket links to its page in `gsd_wiki`. Do not record status in a wiki page, and do not paste plan content into a ticket.

## The schema

The templates live in `gsd-core/templates/fossil-tickets/v<N>/`. The installed version is recorded twice: the repository's ticket-common script holds `set gsd_ticket_schema N`, and `.planning/config.json` holds `tickets.schema_version`.

Columns added to Fossil's default ticket table (v1). The default columns stay, and the `tkt_*` columns are never touched:

| Column | Values |
|---|---|
| `assigned_to` | `unassigned`, the agent (`clanker` by default), a repository login, or a name from `tickets.extra_assignees` |
| `opened_by` | the login that created the ticket |
| `gsd_scope` | `gsd` for work GSD plans and tracks, `external` for work outside GSD |
| `gsd_kind` | `milestone`, `phase`, `plan`, `task`, `todo`, `backlog`, `seed`, `uat-gap`, `debug`, `review-finding`, `external` |
| `gsd_category` | for external work: `bug`, `chore`, `ops`, `support`, `research` (set by `tickets.external_categories`) |
| `gsd_milestone` | for example `v1.2` |
| `gsd_phase` | for example `03` or `03.1` |
| `gsd_plan` | for example `03-01` |
| `gsd_parent` | the uuid of the parent ticket: plan → phase → milestone |
| `gsd_wiki` | the matching wiki page, for example `GSD/phases/03-auth/03-01-PLAN` |
| `gsd_branch` | the executor branch, for example `gsd/03-01` |
| `gsd_checkin` | the check-in that merged the work |

## Statuses

| Status | Meaning |
|---|---|
| `Open` | recorded, not yet planned |
| `Planned` | a plan exists and is ready to execute |
| `In Progress` | someone (or the agent) is working on it |
| `Blocked` | cannot proceed; say why in a remark |
| `Review` | work is done and waits for review or verification |
| `Verified` | verification passed |
| `Closed` | finished |
| `Deferred` | parked on purpose |

The active statuses are `Open`, `Planned`, `In Progress`, `Blocked` and `Review`. Reports and the agent queue count only those.

The normal path for GSD work is `Open` → `Planned` (plan-phase) → `In Progress` (execute-phase) → `Review` (merged, with `gsd_branch` and `gsd_checkin` set) → `Verified` → `Closed` (verify-work).

## Assignees and the agent

- The agent's work queue is every active ticket assigned to `clanker` (or the login in `tickets.agent_assignee`). Assign a ticket to `clanker` to hand it to the agent.
- `tickets apply` creates the `clanker` Fossil user with check-in, wiki and ticket capabilities. Ticket changes the agent makes go through `--as-agent`, so the ticket history and timeline show which work the agent did.
- Fossil's ticket scripts cannot read the user table, so the assignee list is generated from `fossil user list` plus `tickets.extra_assignees` when the schema is applied. After adding or removing a Fossil user, `tickets check` reports `assignees` drift; run `tickets apply` to refresh the list.

## Reports

`tickets apply` installs the full report set. Fossil replaces all reports on import, so GSD ships the stock `All Tickets` report too, and keeps any report whose title does not start with `GSD:`:

- `All Tickets`
- `GSD: All open`
- `GSD: clanker queue` (named after the agent login)
- `GSD: Assigned to me`
- `GSD: By milestone/phase` (a tree of `gsd_parent` links)
- `GSD: External work`
- `GSD: Blocked`
- `GSD: Unassigned` (what `/gsd:inbox` triages)

## Commands

All commands print one JSON object. `gsd_run` is the GSD launcher shim (see `gsd-run-resolver.md`).

| Command | Use |
|---|---|
| `gsd_run tickets check` | compare the live ticket setup with the templates; lists `drift` and the fixing `actions` |
| `gsd_run tickets apply` | install the current templates, refresh the assignee list, create the agent user, record the version |
| `gsd_run tickets migrate` | run the migration steps from the installed version to the current one |
| `gsd_run tickets new --title T --kind K [--scope] [--category] [--milestone] [--phase] [--plan] [--parent UUID] [--wiki PAGE] [--assign LOGIN] [--status S] [--comment TEXT] [--as-agent]` | create a ticket |
| `gsd_run tickets set UUID [--status S] [--assign LOGIN] [--branch B] [--checkin C] [--wiki PAGE] [--comment TEXT] [--field name=value] [--as-agent]` | change a ticket; `--comment` adds a remark |
| `gsd_run tickets list [--status S]... [--open] [--assign] [--kind] [--scope] [--milestone] [--phase] [--plan] [--parent] [--limit N]` | list tickets |
| `gsd_run tickets queue [--limit N]` | the agent's work queue, oldest first |

Values outside the schema (an unknown status, kind, scope, category or assignee) are refused before Fossil runs. A result with `"reason":"could_not_tell"` means Fossil timed out or could not start: treat it as unknown, never as "no tickets".

## Rules

1. One ticket per milestone, phase and plan, linked through `gsd_parent`. A UAT gap, a debug session and a review finding each get their own ticket, parented to the plan or phase they belong to.
2. Find a ticket before creating one: `tickets list --plan 03-01` (or `--phase`, `--milestone`). Never create a second ticket for the same artifact.
3. Set `gsd_wiki` to the wiki page that holds the content.
4. Work outside GSD uses `--kind external` with a `--category`; it shows in the `GSD: External work` report and never in phase progress.
5. Change a ticket's status only through `tickets set`, and add a `--comment` saying why when moving to `Blocked`, `Deferred` or back from `Review`.
6. The agent passes `--as-agent` on every ticket change it makes.
7. Never edit the ticket page scripts or `GSD:` reports by hand: change the templates, release a new schema version with a migration (`gsd-core/templates/fossil-tickets/migrations/README.md`), and let `/gsd:tickets` apply it.
