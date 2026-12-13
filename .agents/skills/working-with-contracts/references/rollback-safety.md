# Rollback safety of a stored change

`board rollback` keeps the live database when the migration count is unchanged, so the previous
release reads what the new one stored. Data that release rejects ships with a migration; a marker
migration is enough (`.agents/skills/working-with-contracts/SKILL.md`, Add a journal event kind).
Sort each stored change by what the previous release does with it. When unsure, migrate.

## No migration

- A new kind: readers skip it. History drops an unknown kind (`historyEvents` in
  `packages/core/src/app/history.ts`), and state reads filter rows by kind in SQL, such as
  `packages/core/src/app/review-tasks.ts`.
- A new optional top-level payload field: payloads are `z.looseObject`, so the field is kept
  (`eventPayloadSchemas` in `packages/contracts/src/events.ts`). A fact schema nested in a
  `*_facts_changed` payload stays strict: see strict stored JSON below.
- A new `ACTORS`, payload or stored enum value that only History summaries read: the summary
  falls back to the fixed text of the kind and the row stays (`payloadSummary` in
  `packages/core/src/app/history.ts`).

## Migration

- A new envelope field: it is a new `event` column, so it brings its own migration, such as
  `packages/core/src/store/migrations/0024_event_via.sql`.
- A new `ACTORS`, payload or stored enum value on a read the previous release depends on: the
  read throws or drops the row. Examples: an operation output throws in `entry.output.parse`
  (`packages/core/src/app/queries.ts`), the move view checks each actor against `actorIdSchema`
  (`packages/contracts/src/ops/move-view-schema.ts`), and review tasks skip a move whose payload
  fails its schema (`packages/core/src/app/review-tasks.ts`).
- A new field in strict stored JSON that the previous release rejects: its reader throws in
  `parseJson` (`packages/core/src/store/json.ts`), or catches the throw and reads the row as
  absent. It needs a migration even when a later poll rebuilds the row. Examples:
  - the fact snapshots in `packages/contracts/src/facts.ts`, and `turnHandedSchema` in
    `packages/contracts/src/ops/turn-schemas.ts` read by `turnHanded` in
    `packages/core/src/app/turns.ts`: the read throws;
  - the review-rule `meta` row in `packages/core/src/app/review-rule.ts`: read as absent, the next
    undecided poll loses the head's `decision` and restarts `undecidedSince`, the 30-minute clock
    (`REVIEW_RULE_UNDECIDED_MS`) that can raise a spurious operator item;
  - the `cancelledChecksSchema` row in `packages/core/src/app/cancelled-checks.ts`: rebuilt with
    each cancelled check's poll count reset.

## The PR

- Add the rollback test and state the data loss as the SKILL.md bullet says. No
  `BREAKING CHANGE:` footer: a marker migration does not make the change a user-visible break
  (`.agents/skills/working-with-contracts/references/breaking-changes.md`).
