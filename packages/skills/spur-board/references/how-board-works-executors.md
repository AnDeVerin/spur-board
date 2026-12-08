# Columns and executors

Part of [Columns and gates](how-board-works-columns.md).

## Columns and executors

`todo`, `triage`, `ready-for-dev`, `dev`, `review`, `product-review`,
`external-review`, `qa`, `ready-to-merge`, `done`.
`projects[].columns[].enabled`: disabled/omitted columns skip gates;
To Do, Dev, Done stay enabled. `triage` is off unless `columns` lists it.

The Todo group is `todo`, `triage` and `ready-for-dev`: the dispatcher never moves a task between them.
Open PR/live worker skips the group.

A task's flow is `dev`, or `reviews` for a reviewed PR: `agent-review` (Review),
`yours`, `author`, `approved`, `done`; see [Reviews](how-board-works-reviews.md).
`projects[].columns` takes `dev` ids only. Ids are unique across flows; `done` is in both.

Manual (operator-only): enabled Todo-group endpoints, else `move_outside_todo_group`;
eligible unbanned open PRs (conflicts too) or live linked workers give `work_started`.
CLI default `--manual`; MCP `task_move`; web API. Both modes: real column, new visit
(same column too). Idle stays until reopened; work/completion follow facts. Ties:
journal order; saved sorts win. Literal non-blank reason (max 20,000 UTF-16 units),
exact in events, one line in history; explicit non-blank key; retry identical input/key.

`--correct` repairs enabled non-Done columns then settles gates; refused
if gates would send the task back to Done on a merged PR (conflict-linked too):
unlink that PR first.

<!-- prettier-ignore-start -->
| Column | Position source | Who moves | Command |
| --- | --- | --- | --- |
| `todo` | New/reopened; manual | Dispatcher/operator | `board move <task> todo --reason <text> --key <key>` |
| `triage` | Manual | Operator | `board move <task> triage --reason <text> --key <key>` |
| `ready-for-dev` | Manual or Project mirror | Operator/mirror | `board move <task> ready-for-dev --reason <text> --key <key>` |
| `dev` | Work start/gate failure/return | Dispatcher/executor/operator | `board move <task> dev --correct --reason <text>` |
| `review` | Gates: internal review | Dispatcher/operator | `board move <task> review --correct --reason <text>` |
| `product-review` | Gates: product review | Dispatcher/operator | `board move <task> product-review --correct --reason <text>` |
| `external-review` | Gates: external approval | Dispatcher/operator | `board move <task> external-review --correct --reason <text>` |
| `qa` | Gates: QA confirmation | Dispatcher/operator | `board move <task> qa --correct --reason <text>` |
| `ready-to-merge` | Gates: merge | Dispatcher/operator | `board move <task> ready-to-merge --correct --reason <text>` |
| `done` | Completion: PR/ticket facts | Dispatcher | None (automatic) |
<!-- prettier-ignore-end -->

Operator order: `board order <task> --before <task> --key <key>` (`--after`, `--top`,
`--bottom`); `board status` shows `position`.

Mirror: `source` on `ready-for-dev`; `column_mirrored` refuses manual moves there.
Each complete read moves idle tasks between it and `todo`, overriding `--correct`.
`board config get`: `group: todo`; `board status`: `columnGroups`.

Each column has one executor: `projects[].columns[].orchestrator`:
`none` (Dev: live worker, else operator; Done: worker wrap-up or none; External
Review: no turn; others: operator), `operator`, or project with role
`orchestrator` or `curator`. The worker owns the code and branch; others never push.

`projects[].spurProjects[].role` accepts `worker`, `operator`, `curator` and
`orchestrator`; a Spur project in several has one role in each.

Top-level `spurProjects[].columns` fills `none` columns board-wide;
`role: operator` there serves operatorless projects not listing it, one
session in each. A project-level binding wins.
