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
- A `meta` cache whose reader catches the throw of `parseJson` and treats the row as absent, when
  a later poll rebuilds everything the previous release needs from that row. Example:
  `cancelledChecksSchema` in `packages/core/src/app/cancelled-checks.ts` reads a bad row as no
  counts, and the next observation writes them again.

## Migration

- A new envelope field: it is a new `event` column, so it brings its own migration, such as
  `packages/core/src/store/migrations/0024_event_via.sql`.
- A new `ACTORS`, payload or stored enum value on a read the previous release depends on: the
  read throws or drops the row. Examples: an operation output throws in `entry.output.parse`
  (`packages/core/src/app/queries.ts`), the move view checks each actor against `actorIdSchema`
  (`packages/contracts/src/ops/move-view-schema.ts`), and review tasks skip a move whose payload
  fails its schema (`packages/core/src/app/review-tasks.ts`).
- A new field in strict stored JSON read with the throwing `parseJson`
  (`packages/core/src/store/json.ts`) and no catch: the fact snapshots in
  `packages/contracts/src/facts.ts`, and `turnHandedSchema` in
  `packages/contracts/src/ops/turn-schemas.ts` read by `turnHanded` in
  `packages/core/src/app/turns.ts`.
- A `meta` row that keeps state a poll cannot rebuild, even when its reader catches the throw.
  The review-rule row in `packages/core/src/app/review-rule.ts` holds the head's `decision` and
  `undecidedSince`: read as absent, the next undecided poll loses the decision and restarts the
  30-minute clock (`REVIEW_RULE_UNDECIDED_MS`), which can raise a spurious operator item.

## The PR

- Add the rollback test and state the data loss as the SKILL.md bullet says. No
  `BREAKING CHANGE:` footer: a marker migration does not make the change a user-visible break
  (`.agents/skills/working-with-contracts/references/breaking-changes.md`).
