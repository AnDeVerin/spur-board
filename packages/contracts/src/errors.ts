import { z } from 'zod';

/**
 * Process exit codes of the CLI. `notApplied` (3) means the command certainly did not take
 * effect; `outcomeUnknown` (5) means it may have, so the caller retries with the same key.
 */
export const EXIT_CODES = {
  ok: 0,
  refused: 1,
  usage: 2,
  notApplied: 3,
  config: 4,
  outcomeUnknown: 5,
} as const;
export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

interface ErrorSpec {
  /** HTTP status the daemon answers with, or `null` for an error raised by the client. */
  status: number | null;
  exit: ExitCode;
  message: string;
  /** What to do next. */
  hint: string;
  recovery: z.output<typeof recoverySchema>;
  /** Replaces `hint` and `recovery` in MCP errors, where the agent session is the client. */
  mcp?: { hint: string; recovery: z.output<typeof recoverySchema> };
  docs: `docs/errors.md#${string}`;
  context: typeof errorContextSchema;
}

/** Named, non-secret context that callers may safely include in an error. */
export const errorContextSchema = z.strictObject({
  clientVersion: z.string().optional(),
  serverVersion: z.string().optional(),
  configPath: z.string().optional(),
  environmentVariable: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .optional(),
  idempotencyKey: z.string().min(1).optional(),
  causeLabel: z
    .enum(['storage_unavailable', 'transport_unavailable', 'internal_failure'])
    .optional(),
});

export const recoverySchema = z
  .strictObject({
    action: z.string().min(1),
    sideEffects: z.enum(['none', 'applied', 'unknown']),
    maxRetries: z.int().nonnegative(),
    retryTiming: z.string().min(1),
    outcomeCheck: z.string().min(1).optional(),
  })
  .refine((value) => value.sideEffects !== 'unknown' || Boolean(value.outcomeCheck), {
    error: 'Unknown outcomes require an outcome check before retry.',
  });

const noRetry = (action: string) => ({
  action,
  sideEffects: 'none' as const,
  maxRetries: 0,
  retryTiming: 'After fixing the cause.',
});
const retry = (action: string, retryTiming = 'After a short delay.') => ({
  action,
  sideEffects: 'none' as const,
  maxRetries: 3,
  retryTiming,
});
const unknownOutcome = {
  action: 'Check the outcome, then retry with the same idempotency key if needed.',
  sideEffects: 'unknown' as const,
  maxRetries: 3,
  retryTiming: 'After checking the outcome, with a short delay.',
  outcomeCheck: 'Read the task or item with `board task <KEY>` before retrying.',
};
const unexpectedOutcome = {
  action:
    'Check whether the request took effect. A read-only request can be repeated; for a mutation, retry with the same idempotency key only after checking the outcome.',
  sideEffects: 'unknown' as const,
  maxRetries: 3,
  retryTiming: 'After checking a mutation outcome, or after a short delay for a read-only request.',
  outcomeCheck:
    'Check the operation result or state before retrying a mutation; a read-only request needs no outcome check.',
};

function spec<T extends ErrorSpec>(code: string, value: Omit<T, 'docs' | 'context'>): T {
  return { ...value, docs: `docs/errors.md#${code}`, context: errorContextSchema } as T;
}

/** Every error an operation or the CLI can report, in a fixed order. */
export const ERRORS = {
  usage: spec('usage', {
    status: 400,
    exit: EXIT_CODES.usage,
    message: 'The input does not match the operation schema.',
    hint: 'Run `board schema` to see the expected input and fix the arguments.',
    recovery: noRetry('Fix the arguments using `board schema`.'),
  }),
  wrong_id_kind: spec('wrong_id_kind', {
    status: 400,
    exit: EXIT_CODES.usage,
    message: 'The ID is valid but names a different kind of object.',
    hint: 'Pass the ID kind the operation expects, e.g. B<n> for a block or a task key for a task.',
    recovery: noRetry('Pass the expected ID kind.'),
  }),
  forbidden: spec('forbidden', {
    status: 403,
    exit: EXIT_CODES.refused,
    message: 'The caller is not allowed to run this operation on this object.',
    hint: 'Check which role may run the operation in `board schema`, or ask the operator.',
    recovery: noRetry('Use an allowed role or ask the operator for access.'),
  }),
  not_operator: spec('not_operator', {
    status: 403,
    exit: EXIT_CODES.refused,
    message: "Only the operator may end a turn's wait early.",
    hint: 'Ask the operator to end the wait; as its holder, submit or return the turn, or start a shorter wait.',
    recovery: noRetry('Ask the operator to end the wait.'),
  }),
  not_found: spec('not_found', {
    status: 404,
    exit: EXIT_CODES.refused,
    message: 'The project, task, block, comment or item does not exist.',
    hint: 'Check the ID with `board status` or `board task <KEY>`.',
    recovery: noRetry('Check the ID and locate the object.'),
  }),
  not_implemented: spec('not_implemented', {
    status: 501,
    exit: EXIT_CODES.refused,
    message: 'This operation is not available in this daemon build.',
    hint: 'Ask the operator to update the daemon to a build with this operation.',
    recovery: noRetry('Update the daemon to a build with this operation.'),
  }),
  block_not_open: spec('block_not_open', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The block is already unblocked.',
    hint: 'Read the task with `board task <KEY>` to see the current blocks.',
    recovery: noRetry('Read the current blocks before choosing another action.'),
  }),
  block_still_open: spec('block_still_open', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The block is still open.',
    hint: 'Answer a question with `board answer <BLOCK> <TEXT>`; comment on another block with `board comment <KEY> <TEXT> --block <BLOCK>`.',
    recovery: noRetry('Answer or comment on the open block instead of following up.'),
  }),
  wrong_block_type: spec('wrong_block_type', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The operation does not apply to this type of block.',
    hint: 'Read the block type with `board task <KEY>` and use the operation for that type.',
    recovery: noRetry('Use the operation for the current block type.'),
  }),
  stale_comment_revision: spec('stale_comment_revision', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The comment has a newer revision than the one acknowledged.',
    hint: 'Read the latest comment revision, then acknowledge that revision.',
    recovery: noRetry('Read the latest comment revision before acknowledging it.'),
  }),
  turn_closed: spec('turn_closed', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The turn is closed: the task was submitted, moved or archived since.',
    hint: 'Read your open turns with `board inbox` and act only on a turn listed there.',
    recovery: noRetry('Read your open turns and act only on a turn listed there.'),
  }),
  not_turn_taker: spec('not_turn_taker', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'This session has not taken the turn.',
    hint: 'Take an open turn with `board inbox ack` first; only the session that took a turn can submit, return or report it.',
    recovery: noRetry(
      'Take an open turn first; only the session that took a turn can submit, return or report it.',
    ),
  }),
  turn_wait_limit: spec('turn_wait_limit', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The turn has used its waits: the count or the total wait time reached the limit.',
    hint: 'Submit or return the turn; the operator gets an inbox item once the wait ends.',
    recovery: noRetry('Submit or return the turn instead of waiting again.'),
  }),
  no_active_wait: spec('no_active_wait', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The turn has no active wait; it ended or never started.',
    hint: 'Read the turn with `board task <KEY>`; there is no wait left to end.',
    recovery: noRetry('Read the turn before ending its wait again.'),
  }),
  submit_basis_invalid: spec('submit_basis_invalid', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The submission basis fields are inconsistent.',
    hint: 'Use from and a nonblank reason for carried, a nonblank reason for skipped, and from only with carried; a submit without sha takes only a nonblank reason, no basis or from.',
    recovery: noRetry('Correct the basis fields and submit again.'),
  }),
  submit_source_not_tested: spec('submit_source_not_tested', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The source has no tested origin on this task.',
    hint: 'Choose a tested submission SHA on this task, or a carried SHA with a tested origin; otherwise test or explicitly skip with a reason.',
    recovery: noRetry('Choose a source with a tested origin on this task or change the basis.'),
  }),
  submit_sha_required: spec('submit_sha_required', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The submit needs a commit SHA.',
    hint: 'Submit the pull request head; only a turn outside Dev on a task with no linked pull request closes without a commit.',
    recovery: noRetry('Submit the pull request head.'),
  }),
  head_mismatch: spec('head_mismatch', {
    status: 409,
    exit: EXIT_CODES.refused,
    message:
      "The commit is not the head GitHub reports for the task's pull request, or a submit by task key found no pull request.",
    hint: "Push the commit to the task's pull request branch and submit the head GitHub shows.",
    recovery: noRetry(
      "Push the commit to the task's pull request branch and submit the head GitHub shows.",
    ),
  }),
  return_not_allowed: spec('return_not_allowed', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'A task can be returned to Dev only from a column right of Dev.',
    hint: 'In Dev, ask with `board ask` instead.',
    recovery: noRetry('In Dev, ask with a block instead of returning the task.'),
  }),
  report_invalid: spec('report_invalid', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The review report contradicts itself or names a turn of another column.',
    hint: 'Report only an agent-review turn. approve needs p1 0 and p2 0; request_changes needs p1 or p2 above 0; both need the review id. skipped needs p1, p2 and p3 all 0.',
    recovery: noRetry('Correct the turn, verdict, review id or counts and report again.'),
  }),
  review_not_allowed: spec('review_not_allowed', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The state of the reviews task does not allow this action.',
    hint: 'Read `board task <KEY> --why`. A round needs a reviews task with an open pull request that is not a draft, the reviews flow in mode on, a readable GitHub source, a bound orchestrator and no cancellation waiting for its confirmation.',
    recovery: noRetry('Read why the task is where it is and act on the named reason first.'),
  }),
  move_not_allowed: spec('move_not_allowed', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The task cannot be corrected to that column.',
    hint: 'Read why with `board task <KEY> --why`; pick an enabled column, and unlink a merged pull request with `board unlink` first.',
    recovery: noRetry(
      'Read why the task is where it is; pick an enabled column, and unlink a merged pull request first.',
    ),
  }),
  move_outside_todo_group: spec('move_outside_todo_group', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'Manual moves require an enabled Todo-group source and destination.',
    hint: 'Pick an enabled Todo-group column; use `board move --correct` to correct a wrong column.',
    recovery: noRetry('Pick an enabled Todo-group column or correct a wrong column.'),
  }),
  work_started: spec('work_started', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'Work has started on this task.',
    hint: 'Read `board task <KEY> --why`; resolve the open pull request or live worker before moving idle work.',
    recovery: noRetry('Resolve the open pull request or live worker before moving idle work.'),
  }),
  column_mirrored: spec('column_mirrored', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The column is mirrored from the project tracker.',
    hint: 'Change the task status in the named project tracker instead.',
    recovery: noRetry('Change the task status in the named project tracker instead.'),
  }),
  order_anchor_invalid: spec('order_anchor_invalid', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The order anchor must be another live task in the same column.',
    hint: 'Pick another task from the same column in `board status`, or use `--top` or `--bottom`.',
    recovery: noRetry(
      'Pick another task from the same column, or place the task at the top or bottom.',
    ),
  }),
  order_not_allowed: spec('order_not_allowed', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: "The task's flow keeps its own column order.",
    hint: 'Leave the order of this task to its flow; reorder only dev flow tasks.',
    recovery: noRetry('Leave the order to the flow; reorder only dev flow tasks.'),
  }),
  takeover_required: spec('takeover_required', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'A reviews-flow turn belongs to its orchestrator; the operator cannot take it over.',
    hint: "Leave the turn to the project's agent-review orchestrator.",
    recovery: noRetry('Leave the turn to the agent-review orchestrator.'),
  }),
  task_archived: spec('task_archived', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The task is archived, so it cannot change.',
    hint: 'Ask an operator to add the task to the board again if work continues.',
    recovery: noRetry('Ask an operator to add the task to the board again if work continues.'),
  }),
  ticket_not_watchable: spec('ticket_not_watchable', {
    status: 409,
    exit: EXIT_CODES.refused,
    message:
      'The task has no open tracker ticket the Board reads on its polls, so it cannot watch its comments.',
    hint: 'Hold without `--watch`: a plain `board hold` still works.',
    recovery: noRetry('Hold without --watch.'),
  }),
  pr_not_watchable: spec('pr_not_watchable', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The task has no open pull request the Board can watch for replies.',
    hint: 'Hold without `--watch`: a plain `board hold` still works.',
    recovery: noRetry('Hold without --watch.'),
  }),
  link_conflict: spec('link_conflict', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'An existing pull request link prevents this change.',
    hint: 'Read the task links and use a different task or resolve the existing pull request link.',
    recovery: noRetry('Read the task links and resolve the blocking pull request.'),
  }),
  retry_not_applicable: spec('retry_not_applicable', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The item is not in a state that can be retried.',
    hint: 'Read the item with `board task <KEY>`; close it if it needs no retry.',
    recovery: noRetry('Read the item and close it if no retry is needed.'),
  }),
  idempotency_key_mismatch: spec('idempotency_key_mismatch', {
    status: 409,
    exit: EXIT_CODES.refused,
    message: 'The idempotency key was already used with a different input.',
    hint: 'Use a new key for a new command, or repeat the earlier input with the same key.',
    recovery: noRetry('Use a new key for new input or repeat the original input.'),
  }),
  identity_unavailable: spec('identity_unavailable', {
    status: 503,
    exit: EXIT_CODES.notApplied,
    message: 'The daemon cannot tell who the caller is right now.',
    hint: 'Ask in your own session, then retry the same command later with its existing idempotency key if it has one.',
    recovery: retry(
      'Ask in your own session, then retry the same command with its existing idempotency key if it has one.',
      'After caller identity is available; wait briefly between retries.',
    ),
  }),
  starting: spec('starting', {
    status: 503,
    exit: EXIT_CODES.notApplied,
    message: 'The daemon is still starting; nothing was applied.',
    hint: 'Wait until the daemon is ready, then retry the command with its existing idempotency key if it has one.',
    recovery: retry(
      'Wait until the daemon is ready, then retry the command with its existing idempotency key if it has one.',
      'After the daemon is ready; wait briefly between retries.',
    ),
  }),
  stopping: spec('stopping', {
    status: 503,
    exit: EXIT_CODES.notApplied,
    message: 'The daemon is stopping; nothing was applied.',
    hint: 'Wait until the daemon is running again, then retry the command with its existing idempotency key if it has one; if it stays stopped, ask in your own session.',
    recovery: retry(
      'Wait until the daemon is running again, then retry the command with its existing idempotency key if it has one; if it stays stopped, ask in your own session.',
      'After the daemon is running again; wait briefly between retries.',
    ),
  }),
  rate_limited: spec('rate_limited', {
    status: 429,
    exit: EXIT_CODES.notApplied,
    message: 'The listener is over one of its limits; nothing was applied.',
    hint: 'Wait at least the Retry-After seconds, then retry the same request.',
    recovery: retry(
      'Wait at least the Retry-After seconds, then retry the same request.',
      'After at least the Retry-After seconds.',
    ),
  }),
  github_unavailable: spec('github_unavailable', {
    status: 503,
    exit: EXIT_CODES.notApplied,
    message: 'GitHub did not confirm current pull request facts.',
    hint: "Follow the message: ask the operator to fix what it names, or retry a read or link once GitHub answers the board's polls; repeat a submit only by task key in shadow mode.",
    recovery: retry(
      'Ask the operator to fix what the message names; retry a read or link once GitHub answers, and repeat a submit only by task key in shadow mode.',
      "After GitHub answers the board's polls.",
    ),
  }),
  tracker_unavailable: spec('tracker_unavailable', {
    status: 503,
    exit: EXIT_CODES.notApplied,
    message: 'The tracker did not answer the ticket and comment read; nothing was applied.',
    hint: "Retry once the tracker answers the Board's polls, or hold without `--watch`.",
    recovery: retry('Retry later, or hold without --watch.'),
  }),
  pr_unavailable: spec('pr_unavailable', {
    status: 503,
    exit: EXIT_CODES.notApplied,
    message: 'GitHub did not answer the pull request read; nothing was applied.',
    hint: "Retry once GitHub answers the Board's polls, or hold without `--watch`.",
    recovery: retry('Retry later, or hold without --watch.'),
  }),
  version_mismatch: spec('version_mismatch', {
    status: 409,
    exit: EXIT_CODES.notApplied,
    message: 'The client and daemon catalog versions do not match; nothing was applied.',
    hint: 'Run `board service restart` to update the daemon, then retry.',
    recovery: noRetry('Run `board service restart`, then retry the command.'),
    mcp: {
      hint: "Restart your agent session so `board mcp` loads the daemon's catalog; if the mismatch remains, run `board service restart`.",
      recovery: noRetry(
        'Restart your agent session; if the mismatch remains, run `board service restart`. Then retry the tool call.',
      ),
    },
  }),
  daemon_unavailable: spec('daemon_unavailable', {
    status: null,
    exit: EXIT_CODES.notApplied,
    message: 'The daemon is not running or cannot be reached; nothing was applied.',
    hint: 'Ask in your own session; the operator can check `board service status`, then run `board service restart`, or `board service install` if the service was never installed. Retry the same command with its existing idempotency key if it has one once the daemon is available.',
    recovery: retry(
      'Ask in your own session, then retry the same command with its existing idempotency key if it has one.',
      'After the daemon is available; wait briefly between retries.',
    ),
  }),
  config: spec('config', {
    status: null,
    exit: EXIT_CODES.config,
    message: 'The configuration is missing or invalid.',
    hint: 'Fix the configuration file named in the error, then run the command again.',
    recovery: noRetry('Fix the named configuration file and retry.'),
    mcp: {
      hint: 'Fix the variable named in `context.environmentVariable` where `board mcp` starts. Only when `context.configPath` is also present, making that config.yaml valid with an `http.port` works instead; `board doctor --offline` names what is wrong in it.',
      recovery: noRetry(
        'Fix the named variable or config.yaml, restarting your agent session after a variable change, then retry the tool call.',
      ),
    },
  }),
  identity_missing: spec('identity_missing', {
    status: null,
    exit: EXIT_CODES.config,
    message:
      'No caller identity was found: this is not a Spur session and no .spur-board/token was found walking up from the current folder.',
    hint: 'Run the command in a Spur session of a project listed in config.yaml, or send that session the request with `spur send <session id> "<request>"`. With Slack (slack.channels set in config.yaml), you can instead run `board token create --name <name> --into <folder>` and ask the operator to approve the request in Slack.',
    recovery: noRetry('Get a caller identity as the fix says, then run the command again.'),
  }),
  service_start_failed: spec('service_start_failed', {
    status: null,
    exit: EXIT_CODES.config,
    message: 'The service unit is installed, but the service did not start.',
    hint: 'Read why it failed with `journalctl --user -u spur-board.service -n 100` and run `board doctor`; systemd keeps restarting the service until the cause is fixed.',
    recovery: {
      action:
        'Fix the cause shown by `journalctl --user -u spur-board.service -n 100` and `board doctor`, then run `board service restart`.',
      sideEffects: 'applied',
      maxRetries: 0,
      retryTiming: 'After fixing the cause.',
    },
  }),
  update_rolled_back: spec('update_rolled_back', {
    status: null,
    exit: EXIT_CODES.config,
    message: 'The update failed, so the board is back on the version it ran before.',
    hint: 'Fix the cause named in this error, then run `board update` again.',
    recovery: noRetry('Fix the reported cause, then run `board update` again.'),
  }),
  update_source_too_old: spec('update_source_too_old', {
    status: null,
    exit: EXIT_CODES.config,
    message:
      'The update started on a release too old to update straight to this one, so the new version did not start.',
    hint: 'Update to the release the error names first, then run `board update` again.',
    recovery: noRetry(
      'Update to the release the error names first, then run `board update` again.',
    ),
  }),
  rollback_failed: spec('rollback_failed', {
    status: null,
    exit: EXIT_CODES.config,
    message:
      'A rollback step failed; the package, database or service may be only partly restored.',
    hint: 'Fix the step named in this error, then run `board rollback --yes` again.',
    recovery: {
      action: 'Fix the reported step, then run `board rollback --yes`.',
      sideEffects: 'applied',
      maxRetries: 0,
      retryTiming: 'After fixing the reported step.',
    },
  }),
  outcome_unknown: spec('outcome_unknown', {
    status: null,
    exit: EXIT_CODES.outcomeUnknown,
    message: 'The connection was lost after the request was sent; it may have been applied.',
    hint: 'Run the command again with the same idempotency key to learn the outcome.',
    recovery: unknownOutcome,
  }),
  unexpected: spec('unexpected', {
    status: 500,
    exit: EXIT_CODES.outcomeUnknown,
    message: 'An unexpected failure occurred; the outcome may be unknown.',
    hint: 'Use the trace reference in the daemon log; repeat reads or check a mutation outcome before retrying with the same key.',
    recovery: unexpectedOutcome,
  }),
} as const satisfies Record<string, ErrorSpec>;
export type ErrorCode = keyof typeof ERRORS;

/** Codes the daemon answers with: those with an HTTP status. */
export type ServerErrorCode = {
  [K in ErrorCode]: (typeof ERRORS)[K]['status'] extends null ? never : K;
}[ErrorCode];

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

export function err<E>(error: E): { ok: false; error: E } {
  return { ok: false, error };
}
