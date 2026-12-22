# GSD ticket schema migrations

`gsd-tools tickets migrate` moves a repository from the schema version it has
installed to the newest version under `gsd-core/templates/fossil-tickets/v<N>/`.
It reads the installed version from the `set gsd_ticket_schema N` line in the
repository's ticket-common script, then runs one migration file per version
step, in order.

There are no migrations yet: v1 is the first schema.

## File format

One JSON file per version step, named `<from>-to-<to>.json`, where `to` is
`from + 1`:

```json
{
  "from": 1,
  "to": 2,
  "description": "What changes and why.",
  "steps": [
    { "op": "apply_templates" },
    { "op": "remap", "field": "status", "map": { "Review": "In Review" } },
    { "op": "backfill", "field": "gsd_priority", "value": "normal" }
  ]
}
```

Steps run in the order listed:

| op | Effect |
|---|---|
| `apply_templates` | Installs the `v<to>` templates: the ticket table (new columns), the page scripts and the full report set, the same way `tickets apply` does. Put it first whenever a later step writes a new column, because `fossil ticket set` rejects unknown fields. |
| `remap` | For every ticket whose `field` holds a key of `map`, runs `fossil ticket set <uuid> <field> <new value>`. The change is a normal ticket change artifact, so it syncs and shows in the ticket history. |
| `backfill` | Sets `field` to `value` on every ticket where it is NULL or empty. |

## Rules

- Never drop or rename a column. Ticket rows are rebuilt from the synced change
  artifacts, so a column that disappears loses its history. Add a new column
  and remap into it instead.
- Never touch the `tkt_*` columns.
- A version directory is never edited after release. Make a new `v<N+1>/` and
  a migration to it.
- Migration changes are made as the user running the command. Pass
  `--as-agent` to make them as the agent user.
