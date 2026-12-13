---
name: working-with-contracts
description: Rules for changing packages/contracts - zod schemas, config fields, enums, journal event kinds, port contracts, breaking changes and PR order. Use when you add or change anything under packages/contracts/ or review such a diff. Don't use for package boundaries (use working-in-the-monorepo).
---

# Working with contracts

`packages/contracts/` holds the shapes every package agrees on. Where a test or lint enforces a
rule, the rule names it.

## When to use

- Any edit under `packages/contracts/`, or to `scripts/gen-config-schema.ts` or
  `scripts/gen-ops-snapshot.ts`.
- For package boundaries and dependencies, use `working-in-the-monorepo`.

## Single source of types

Each shape is defined once, as a zod schema or a named `as const` list. Read
`.agents/skills/working-with-contracts/references/single-source.md`.

## Add a config field

Read `.agents/skills/working-with-contracts/references/config-field.md`.

## Add an enum value

Read `.agents/skills/working-with-contracts/references/enum-value.md`.

## Add a journal event kind

- Add it to `EVENT_KINDS`.
- Add its payload to `eventPayloadSchemas` as `z.looseObject` (or a `z.discriminatedUnion` of
  loose objects), enum fields as `z.enum(<LIST>)`. The `satisfies` makes a missing payload a
  compile error.
- Add a `samples` entry in `packages/contracts/test/events.test.ts` and update the kind-count test
  under `describe('event kinds')` there. That is a changed expected value: list it under Changed
  checks (`gitflow`).
- An existing kind only gains optional payload fields. Renaming or removing a kind or field, or
  adding a required field, is a user-visible break.
- `parseEvent` returns `skipped` for a kind it does not know. Callers treat `skipped` as ignore,
  never as an error.
- Envelope: `eventEnvelopeSchema` is a plain `z.object` and drops unknown keys. Add a new envelope
  field to it as optional; a required one makes stored lines `invalid`, a user-visible break.
- An older release skips a new kind and keeps a new optional top-level payload field (a fact
  schema inside a loose payload stays strict): no migration. A new envelope field is an `event`
  column with its own migration.
- An older release rejects a new `ACTORS`, payload or stored enum value. Migrate when a read it
  depends on throws or drops the row: an operation output (`entry.output.parse` in
  `packages/core/src/app/queries.ts`) or a state read like the move view or review tasks. A value
  only History summaries read falls back to fixed text (`payloadSummary` in
  `packages/core/src/app/history.ts`): no migration.
- Core reads strict stored JSON, such as the fact snapshots in `packages/contracts/src/facts.ts`
  and `turnHandedSchema`, with a throwing `parseJson` (`packages/core/src/store/json.ts`), so an
  older release rejects a new field. A `meta` cache whose reader catches the throw and rebuilds
  the row on a later poll, such as `cancelledChecksSchema`, needs none.
- Data the previous release rejects ships with a migration; a marker migration is enough.
  `board rollback` restores the pre-update backup on a migration count change (`schemaChanged` in
  `packages/cli/src/update.ts`). Add a case to `describe('board rollback')` in
  `packages/cli/test/update.test.ts`: the update installs the real
  `packages/core/src/store/migrations` files, the snapshot holds them without this PR's file, and
  rollback reports `database: 'restored'`. The PR Risk section and squash commit body say a
  rollback loses board activity since the update. No `BREAKING CHANGE:` footer.
- Do not bump `EVENT_VERSION` for a new kind, a new optional field or a new enum value. Bump it
  only for an envelope change the current reader cannot read; that bump is a user-visible break,
  and the reader keeps parsing every earlier `v`.

## Add or change an operation

Operations, error codes and typed IDs: read
`.agents/skills/working-with-contracts/references/operation.md`.

## Port contract

Adding or changing a port, its obligations or capabilities: read
`.agents/skills/working-with-contracts/references/port-contract.md`.

## Breaking changes

Read references/breaking-changes.md for the user-visible break and rename rules.

## PR order

- Contract-first for a new port, port member or required field: the contracts PR merges before
  consumers. It may carry enforcing tooling in `scripts/`, `eslint/` or `packages/testkit/`. A
  new required port member is the exception once implementations exist: see
  `references/port-contract.md`.
- A new kind, enum value or optional field ships in one PR with its first writer and
  reader, the contracts change as its first commit; the squash merge lands them as one commit.
- A rename is never contract-first. An internal rename is one PR with contracts and every
  consumer.
- A user-visible rename of stored data or config is the expand PR, contracts and writers
  together; config renames get a later removal PR.

## Checks

- After a config, operation, error code, enum or ID schema change, run `pnpm gen`, commit every
  file it changes, then run `pnpm check`.
