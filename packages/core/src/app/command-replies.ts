import {
  formatInstant,
  OPERATIONS,
  type GateConditionState,
  type RichText,
} from '@spur-board/contracts';
import type { z } from 'zod';

function line(text: string): RichText[number] {
  return { kind: 'paragraph', children: [{ kind: 'text', text }] };
}

function quote(text: string): RichText[number] {
  return { kind: 'quote', children: [{ kind: 'text', text }] };
}

type TaskGet = z.output<Extract<(typeof OPERATIONS)[number], { id: 'task.get' }>['output']>;

function submissionLines(submission: TaskGet['submission'], tz: string): RichText {
  if (submission === undefined) return [];
  if (submission === null) return [line('No submissions yet.')];
  return [
    line(
      `Latest submission: ${submission.column}, ${formatInstant(submission.at, tz)}, ${submission.sha}, basis ${submission.basis}${submission.from === null ? '' : `, from ${submission.from}`}${submission.testedOrigin === null ? '' : `, tested origin ${submission.testedOrigin}`}, pending ${String(submission.pending)}, voided ${String(submission.voided)}.`,
    ),
    ...(submission.reason === null ? [] : [quote(submission.reason)]),
  ];
}

/** The open turn: who executes it, when it opened and whether it was acked. */
function turnLine(
  turn: Omit<NonNullable<TaskGet['turn']>, 'closed'> | null,
  tz: string,
): RichText[number] {
  if (turn === null) return line('No open turn.');
  const ack =
    turn.taken === null
      ? 'not acked'
      : `acked by ${turn.taken.by} at ${formatInstant(turn.taken.at, tz)}`;
  return line(
    `Turn ${turn.id} (${turn.column}, ${turn.addressee}), opened ${formatInstant(turn.at, tz)}: ${ack}.`,
  );
}

/** Failed and waiting conditions lead a column's line; unchecked and met follow. */
const STATE_ORDER = { failed: 0, waiting: 0, unchecked: 1, met: 2 } satisfies Record<
  GateConditionState,
  number
>;

/**
 * The why reply: the column and holds, every condition of each enabled column whose own gate
 * fails, the enabled columns whose gate passes, the waiver, the open turn, the open blocks and the
 * last moves. Agent and operator text is quoted.
 */
function whyLines(
  key: string,
  why: NonNullable<TaskGet['why']>,
  blocks: TaskGet['blocks'],
  tz: string,
): RichText {
  const mode =
    why.dispatcher === null
      ? ' (project not configured)'
      : why.dispatcher === 'shadow'
        ? ' (shadow)'
        : '';
  const here = why.gates.find((gate) => gate.column === why.column);
  const passing = why.gates.filter((gate) => gate.enabled && gate.ok).map((gate) => gate.column);
  return [
    line(`Task ${key} is in ${why.column}${mode}.`),
    ...(why.holds.length === 0 ? [] : [line(`Held: ${why.holds.join(', ')}.`)]),
    ...(why.waiting ?? []).map((entry) =>
      line(`${entry.text.charAt(0).toUpperCase()}${entry.text.slice(1)}.`),
    ),
    ...(why.alsoOn ?? []).map((entry) => line(`${entry.text}.`)),
    ...why.gates
      .filter((gate) => gate.enabled && !gate.ok)
      .map((gate) =>
        line(
          `${gate.column}: ${gate.conditions
            .toSorted((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state])
            .map(
              (condition) =>
                `${condition.condition} ${condition.state}${condition.reason === null ? '' : ` (${condition.reason})`}`,
            )
            .join(', ')}`,
        ),
      ),
    ...(passing.length === 0 ? [] : [line(`Gates passing: ${passing.join(', ')}.`)]),
    ...(here === undefined
      ? []
      : [
          line(
            here.blockedIn === null
              ? `The ${why.column} gate passes.`
              : `The ${why.column} gate is blocked at ${here.blockedIn}.`,
          ),
        ]),
    ...(why.checksWaivedBy === null
      ? []
      : [line(`Dev checks are waived by ${why.checksWaivedBy}.`)]),
    turnLine(why.turn, tz),
    ...blocks
      .filter((block) => block.state === 'open')
      .flatMap((block) => [line(`Open block ${block.id} (${block.type}):`), quote(block.reason)]),
    ...why.moves.flatMap((move) => {
      const gate = move.gate.length === 0 ? '' : `: ${move.gate.join(', ')}`;
      const text = move.reason === 'returned' && move.text !== null ? ` ${move.text}` : '';
      const moved = line(
        `${formatInstant(move.at, tz)}: ${move.from} to ${move.to} (${move.reason}${text}${gate})`,
      );
      return (move.reason === 'corrected' || move.reason === 'manual') && move.text !== null
        ? [moved, quote(move.text)]
        : [moved];
    }),
  ];
}

/**
 * A compact Slack view of the same validated catalog output used by CLI and MCP, with times in the
 * time zone `tz`.
 */
export function commandReply(
  id: 'status.get' | 'task.get' | 'task.history',
  value: unknown,
  input: unknown,
  tz: string,
): { body: RichText; cliHint: string } {
  if (id === 'status.get') {
    const operation = OPERATIONS.find((entry) => entry.id === 'status.get');
    if (operation === undefined) throw new Error('status.get is missing from the catalog');
    const status = operation.output.parse(value);
    return {
      cliHint: `board ${operation.cli.command}`,
      body: [
        line(
          `Board status: ${String(status.tasks.length)} tasks, ${String(status.items.length)} items needing attention.`,
        ),
        // Items first: a long Slack reply is cut from the tail, so task lines drop before items.
        ...status.items.map((item) => line(`${item.key}: ${item.summary}`)),
        ...status.tasks.map((task) =>
          line(
            `${task.key}: ${task.column}${task.shadowDiffers === true ? `, shadow ${String(task.shadowColumn)}` : ''} (${task.membership})`,
          ),
        ),
        line(
          `Unlinked: ${String(status.unlinkedPrs.length)} pull requests, ${String(status.unlinkedSessions.length)} sessions${
            status.hiddenUnlinkedPrs + status.hiddenUnlinkedSessions === 0
              ? ''
              : `; ${String(status.hiddenUnlinkedPrs)} pull requests and ${String(status.hiddenUnlinkedSessions)} sessions finished over 7 days ago are hidden`
          }.`,
        ),
        ...status.sources.map((source) =>
          line(
            `${source.source}: ${source.blindReason !== null ? `blind (${source.blindReason})` : source.warmingUp ? 'warming up' : source.stale ? 'stale' : 'current'}`,
          ),
        ),
        ...(status.warmingUp ? [line('Sources are warming up.')] : []),
        ...(status.spurUnavailable === null ? [] : [line(status.spurUnavailable)]),
        ...(status.hostLoad === null ? [] : [line(status.hostLoad)]),
      ],
    };
  }
  if (id === 'task.get') {
    const operation = OPERATIONS.find((entry) => entry.id === 'task.get');
    if (operation === undefined) throw new Error('task.get is missing from the catalog');
    const result = operation.output.parse(value);
    const request = operation.input.parse(input);
    if (request.why === true && result.why !== undefined) {
      return {
        cliHint: `board ${operation.cli.command} ${request.task} --why`,
        body: [
          ...whyLines(result.task.key, result.why, result.blocks, tz),
          ...submissionLines(result.submission, tz),
        ],
      };
    }
    return {
      cliHint: `board ${operation.cli.command} ${request.task}`,
      body: [
        line(`Task ${result.task.key}: ${result.task.column} (${result.task.membership})`),
        turnLine(result.turn, tz),
        ...submissionLines(result.submission, tz),
        ...result.links.flatMap((link) =>
          link.kind === 'pr'
            ? [line(`Pull request ${link.ref}: ${link.state ?? 'not observed yet'}`)]
            : [],
        ),
        ...result.blocks.flatMap((block) => [
          line(`Block ${block.id} (${block.state}, ${block.type}):`),
          quote(block.reason),
        ]),
        ...result.comments.flatMap((comment) => [
          line(`Comment ${comment.id} by ${comment.author}:`),
          quote(comment.text),
        ]),
      ],
    };
  }
  const operation = OPERATIONS.find((entry) => entry.id === 'task.history');
  if (operation === undefined) throw new Error('task.history is missing from the catalog');
  const history = operation.output.parse(value);
  const request = operation.input.parse(input);
  return {
    cliHint: `board ${operation.cli.command} ${request.task}`,
    body: [
      line(`Task ${history.task.key} history:`),
      ...history.events.map((event) =>
        line(`${formatInstant(event.at, tz)}: ${event.summary} (${event.kind})`),
      ),
    ],
  };
}
