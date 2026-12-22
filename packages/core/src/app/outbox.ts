// Outbox kinds, their payloads and the producers that write them inside the caller's transaction.
import { createHash } from 'node:crypto';
import {
  actorIdSchema,
  BLOCK_TYPES,
  conversationRefSchema,
  messageRefSchema,
  PERSONA_ROLES,
  reviewsSpaceConfigured,
  slackConfigured,
  type ActorId,
  type BlockType,
  type Config,
  type ConversationRef,
  type Persona,
  type Action,
  type RichText,
  type SpaceId,
} from '@spur-board/contracts';
import { sql, type ExpressionBuilder } from 'kysely';
import { z } from 'zod';
import { modeOf } from '../domain/flows.ts';
import type { OutboxState, Row, Tables } from '../store/schema.ts';
import { taskUrl, type Trx } from './board-utils.ts';
import { blockSubject, rowSubject } from './subject.ts';
import { TASKLESS_FEED_KEY, raiseItemWith } from './item-raise.ts';
import { SCAN_PENDING, checkGatewayStrings, scanConfig } from './secrets.ts';

export const OUTBOX_KINDS = [
  'conversation.open',
  'conversation.reply',
  'conversation.close',
  'conversation.notice',
  'feed.line',
  'feed.line.edit',
  'doorbell',
] as const;
export type OutboxKind = (typeof OUTBOX_KINDS)[number];

/**
 * The space a kind is delivered into by default; doorbells go to Spur, not to a gateway space.
 * A row's stored `outbox.space` overrides it (`rowSpace`): a reviews-flow task's feed lines and
 * their edits go to `reviews` while that space is configured, and with
 * `slack.systemBlocksInFeed` a system block's thread goes to `feed`, or `reviews` for a
 * reviews-flow task.
 */
export const KIND_SPACE = {
  'conversation.open': 'orchestrators',
  'conversation.reply': 'orchestrators',
  'conversation.close': 'orchestrators',
  'conversation.notice': 'orchestrators',
  'feed.line': 'feed',
  'feed.line.edit': 'feed',
  doorbell: null,
} as const satisfies Record<OutboxKind, SpaceId | null>;

/** Lower goes first within a space. */
export const KIND_PRIORITY = {
  'conversation.open': 0,
  'conversation.reply': 0,
  'conversation.close': 1,
  'conversation.notice': 0,
  'feed.line': 2,
  'feed.line.edit': 2,
  doorbell: 0,
} as const satisfies Record<OutboxKind, number>;

const persona = z.strictObject({
  name: z.string().min(1),
  role: z.enum(PERSONA_ROLES),
  icon: z.string().min(1).optional(),
});
const id = z.int().positive();

const closePayload = z.strictObject({
  /** The task key, or `<project> (project)` for a project-level block. */
  key: z.string().min(1),
  text: z.string(),
  persona,
  /** Null for a project-level block. */
  taskId: id.nullable(),
  blockId: id,
  commentId: id.nullable(),
  targetConversation: conversationRefSchema.optional(),
});
const openPayload = closePayload.extend({ title: z.string().min(1) });
const replyPayload = closePayload.extend({ commentId: id });
/** A board reply in a thread the operator started that opened no block; `key` names the board. */
const noticePayload = z.strictObject({
  key: z.string().min(1),
  text: z.string().min(1),
  persona,
  targetConversation: conversationRefSchema,
});
const feedLineEditPayload = z.strictObject({
  key: z.string().min(1),
  text: z.string(),
  persona,
  itemKey: z.string().min(1),
  taskId: id.optional(),
});
const feedLinePayload = feedLineEditPayload.extend({ title: z.string().min(1) });
const actionPayload = z.strictObject({
  id: z.string(),
  label: z.string(),
  confirm: z.string().exactOptional(),
});
const tokenCardPayload = z.strictObject({
  name: z.string(),
  /** Set with `projects`, its comma-separated projects, on an integration token's card. */
  kind: z.literal('integration').optional(),
  projects: z.string().optional(),
  folder: z.string(),
  createdAt: z.iso.datetime(),
  approvedAt: z.iso.datetime(),
  revoked: z.strictObject({ by: actorIdSchema, at: z.iso.datetime() }).optional(),
});
/**
 * `text` is the line's summary; a row without `resolved` predates the resolved rendering. A
 * `tokenCard` edit renders the card; `actions` replace the line's, and none removes them.
 */
const feedEditPayload = feedLineEditPayload.extend({
  url: z.url().optional(),
  /** `project`: the item's board project, which the resolver's role is read in; absent before #1020. */
  resolved: z
    .strictObject({
      by: actorIdSchema,
      at: z.iso.datetime(),
      project: z.string().min(1).optional(),
    })
    .optional(),
  tokenCard: tokenCardPayload.optional(),
  actions: z.array(actionPayload).optional(),
});
export type FeedEditPayload = z.output<typeof feedEditPayload>;
/** A curator answer's question and answer, shortened; a row without it renders `text`. */
const exchange = z.strictObject({
  block: z.string().min(1),
  taskTitle: z.string().min(1).optional(),
  question: z.string(),
  answer: z.string(),
  note: z.string().min(1).optional(),
  askedBy: z.string().min(1),
  answeredBy: z.string().min(1),
  outcome: z.literal('unblocked'),
});
/** One piece of a feed line: plain text, or a command shown as code on one line. */
const segment = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string() }),
  z.strictObject({ kind: z.literal('code'), text: z.string().regex(/^[^\n]+$/) }),
]);
export type FeedSegment = z.output<typeof segment>;

/**
 * A field of an outbox row's payload, or null when the payload is not JSON: `json_extract` throws
 * on one, and one unreadable row must not fail a lookup made for another row.
 */
export function payloadField<T>(path: `$.${string}`) {
  return sql<T | null>`case when json_valid(payload) then json_extract(payload, ${path}) end`;
}

/** The `last_error` of a gateway row a start without Slack retired; it was never sent. */
export const SLACK_OFF = 'slack off';

/**
 * Leaves out rows retired as Slack off, so a thread's tail is its last row that may have been
 * sent: a reply or close written after Slack is back follows that row, not a retired one.
 */
function notRetired(eb: ExpressionBuilder<Tables, 'outbox'>) {
  return eb.or([eb('state', '!=', 'dead'), eb('last_error', 'is not', SLACK_OFF)]);
}

/** The plain summary of `segments`: what is scanned, stored on the item and struck. */
export function feedText(segments: readonly FeedSegment[]): string {
  return segments.map((part) => part.text).join('');
}

/**
 * `segments`, when set, is the line's rich form of `text`; a mismatch is never sent. `blockType`
 * is the type of the operator block the line stands for; lines queued before it existed lack it.
 */
const feedLineWithLinkPayload = feedLinePayload
  .extend({
    itemId: id.optional(),
    blockType: z.enum(BLOCK_TYPES).optional(),
    url: z.url().optional(),
    actions: z.array(actionPayload).optional(),
    exchange: exchange.optional(),
    segments: z.array(segment).optional(),
  })
  .refine((line) => line.segments === undefined || line.text === feedText(line.segments), {
    error: 'text does not match segments',
    path: ['text'],
  });
export type FeedLinePayload = z.output<typeof feedLineWithLinkPayload>;
/**
 * An informational feed line `slack.feedLines` can switch off; operator item lines have none.
 * `operatorBlock` is an item line: `reconcileItems` reads it, not the outbox.
 */
export type FeedLine = Exclude<keyof Config['slack']['feedLines'], 'operatorBlock'>;
const doorbellPayload = z.strictObject({
  session: z.string().min(1),
  text: z.string(),
  notificationId: id.optional(),
  ring: z.int().min(1).max(3).optional(),
  /** When a skill reload message was queued; rings never carry it. */
  queuedAt: z.iso.datetime().optional(),
});

/** A row's kind with its parsed payload. */
export const outboxBodySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('conversation.open'), payload: openPayload }),
  z.strictObject({ kind: z.literal('conversation.reply'), payload: replyPayload }),
  z.strictObject({ kind: z.literal('conversation.close'), payload: closePayload }),
  z.strictObject({ kind: z.literal('conversation.notice'), payload: noticePayload }),
  z.strictObject({ kind: z.literal('feed.line'), payload: feedLineWithLinkPayload }),
  z.strictObject({ kind: z.literal('feed.line.edit'), payload: feedEditPayload }),
  z.strictObject({ kind: z.literal('doorbell'), payload: doorbellPayload }),
]);
export type OutboxBody = z.output<typeof outboxBodySchema>;

/** `outbox.external_ref` of a done gateway row: the thread's conversation and the message. */
export const deliveredRefSchema = z.strictObject({
  conversation: conversationRefSchema,
  message: messageRefSchema,
  permalink: z.string().min(1),
});
export type DeliveredRef = z.output<typeof deliveredRefSchema>;

/** Every delivered text starts with the task key; the text follows as a quote. */
export function renderBody(key: string, text: string): RichText {
  return [
    { kind: 'paragraph', children: [{ kind: 'text', text: key }] },
    { kind: 'quote', children: [{ kind: 'text', text }] },
  ];
}

/**
 * A curator answer line: the task link and title, the question, the answer, the note, then the
 * block, who asked, who answered and the outcome as muted details.
 */
export function exchangeBody(
  payload: Pick<FeedLinePayload, 'key' | 'url'> & { exchange: z.output<typeof exchange> },
): RichText {
  const { exchange: line } = payload;
  return [
    {
      kind: 'paragraph',
      children: [
        payload.url === undefined
          ? { kind: 'text', text: payload.key }
          : { kind: 'link', url: payload.url, text: payload.key },
        ...(line.taskTitle === undefined
          ? []
          : [{ kind: 'text' as const, text: ` ${line.taskTitle}` }]),
      ],
    },
    {
      kind: 'paragraph',
      children: [
        { kind: 'emphasis', text: 'Q:' },
        { kind: 'text', text: ` ${line.question}` },
      ],
    },
    {
      kind: 'paragraph',
      children: [
        { kind: 'emphasis', text: 'A:' },
        { kind: 'text', text: ` ${line.answer}` },
      ],
    },
    ...(line.note === undefined
      ? []
      : [{ kind: 'paragraph' as const, children: [{ kind: 'italic' as const, text: line.note }] }]),
    {
      kind: 'context',
      children: [
        {
          kind: 'text',
          text: `${line.block} · asked by ${line.askedBy} · answered by ${line.answeredBy} · ${line.outcome}`,
        },
      ],
    },
  ];
}

/**
 * A distinct semantic ring. Transport retries reuse this row and its text. A restarted series
 * (`series` > 0) and a ring after the task was archived (`archives` > 0) get their own keys.
 * Every ring of a key whose earlier rows all finished (a move or archive killed them, or a
 * handover reset the series after they were delivered) takes the next handover generation
 * `:h<n>`, `n` being how many rows the key has, so a finished ring never blocks its successor.
 * A row of the key still waiting in the outbox is returned instead. Unsuffixed keys stay as
 * before.
 */
export async function enqueueDoorbell(
  trx: Trx,
  input: {
    notificationId: number;
    ring: number;
    session: string;
    text: string;
    at: Date;
    series?: number;
    archives?: number;
  },
): Promise<number> {
  const series = input.series ?? 0;
  const archives = input.archives ?? 0;
  const base = `doorbell:${String(input.notificationId)}:${input.session}:${String(input.ring)}${
    series > 0 ? `:s${String(series)}` : ''
  }${archives > 0 ? `:a${String(archives)}` : ''}`;
  // The key and its generations `<base>:h<n>`: a range of the unique `dedupe_key` index.
  const rows = await trx
    .selectFrom('outbox')
    .select(['id', 'state'])
    .where((eb) =>
      eb.or([
        eb('dedupe_key', '=', base),
        eb.and([eb('dedupe_key', '>', `${base}:h`), eb('dedupe_key', '<', `${base}:i`)]),
      ]),
    )
    .execute();
  const waiting = rows.find((row) => row.state === 'pending' || row.state === 'in_flight');
  if (waiting !== undefined) return waiting.id;
  const row = await insertOutbox(trx, {
    kind: 'doorbell',
    dedupeKey: rows.length > 0 ? `${base}:h${String(rows.length)}` : base,
    payload: {
      notificationId: input.notificationId,
      ring: input.ring,
      session: input.session,
      text: input.text,
    },
    parent: null,
    at: input.at,
  });
  if (row.id === null) throw new Error('Doorbell cannot be blocked by gateway scan');
  return row.id;
}

/**
 * Moves the doorbell rows of the worker's notifications on task `taskId`, other than `exceptId`,
 * that wait in the outbox to the front, in outbox id order, ahead of rings reconcile enqueues
 * next. A row in retry backoff (`attempts > 0`) keeps its wait.
 */
export async function promoteWorkerDoorbells(
  trx: Trx,
  taskId: number,
  at: Date,
  exceptId?: number,
): Promise<void> {
  let others = trx
    .selectFrom('notification')
    .select('id')
    .where('task_id', '=', taskId)
    .where('role', '=', 'worker');
  if (exceptId !== undefined) others = others.where('id', '!=', exceptId);
  await trx
    .updateTable('outbox')
    .set({ next_at: at.toISOString() })
    .where('kind', '=', 'doorbell')
    .where('state', '=', 'pending')
    .where('attempts', '=', 0)
    .where(sql<number>`json_extract(payload, '$.notificationId')`, 'in', others)
    .execute();
}

/** Every skill reload key starts with it; the next key after the range ends in `;`. */
export const SKILL_RELOAD_KEY_PREFIX = 'doorbell:skill-reload:';

/** The key holds no install time, so a session gets at most one reload message per version. */
export function skillReloadKey(version: string, session: string): string {
  return `${SKILL_RELOAD_KEY_PREFIX}${version}:${session}`;
}

/**
 * Asks one session to re-read the board skill after an install of `version`; `queuedAt` lets a
 * reader tell a message older than the latest install. Returns whether this call inserted it.
 */
export async function enqueueSkillReload(
  trx: Trx,
  input: { session: string; version: string; text: string; at: Date },
): Promise<boolean> {
  const row = await insertOutbox(trx, {
    kind: 'doorbell',
    dedupeKey: skillReloadKey(input.version, input.session),
    payload: { session: input.session, text: input.text, queuedAt: input.at.toISOString() },
    parent: null,
    at: input.at,
  });
  if (row.id === null) throw new Error('Doorbell cannot be blocked by gateway scan');
  return row.inserted;
}

/**
 * The key includes the item raise, so a restart cannot add a second line. A line with a `parent`
 * waits for that row's delivery and dies with it.
 */
export async function enqueueFeedLine(
  trx: Trx,
  input: {
    itemId: number;
    itemKey: string;
    raise: number;
    key: string;
    text: string;
    title: string;
    url: string;
    taskId: number | null;
    actions?: readonly Action[];
    segments?: readonly FeedSegment[];
    blockType?: BlockType;
    at: Date;
  },
  parent: number | null = null,
): Promise<number | null> {
  const row = await insertOutbox(trx, {
    kind: 'feed.line',
    dedupeKey: `feed.line:${input.itemKey}:${String(input.raise)}`,
    payload: {
      key: input.key,
      text: input.text,
      title: input.title,
      persona: { name: 'board', role: 'board' },
      itemKey: input.itemKey,
      itemId: input.itemId,
      taskId: input.taskId ?? undefined,
      ...(input.url === '' ? {} : { url: input.url }),
      actions: input.actions,
      ...(input.segments === undefined ? {} : { segments: input.segments }),
      ...(input.blockType === undefined ? {} : { blockType: input.blockType }),
    },
    parent,
    at: input.at,
  });
  return row.id;
}

/**
 * One installation or upgrade announcement per published version; none while
 * `slack.feedLines.live` is false.
 */
export async function enqueueLiveFeedLine(
  trx: Trx,
  input: { version: string; text: string; at: Date },
): Promise<number | null> {
  const row = await insertOutbox(trx, {
    kind: 'feed.line',
    line: 'live',
    dedupeKey: `doctor:live:${input.version}`,
    payload: {
      key: 'spur-board',
      text: input.text,
      title: 'spur-board is live',
      persona: { name: 'board', role: 'board' },
      itemKey: `doctor:live:${input.version}`,
    },
    parent: null,
    at: input.at,
  });
  return row.id;
}

/**
 * A taskless board line keyed by `dedupeKey`, so a replay adds none. Its caller caps every
 * name it carries.
 */
export async function enqueueBoardFeedLine(
  trx: Trx,
  input: {
    dedupeKey: string;
    itemKey: string;
    text: string;
    title: string;
    actions?: readonly Action[];
    segments?: readonly FeedSegment[];
    at: Date;
  },
): Promise<number | null> {
  const row = await insertOutbox(trx, {
    kind: 'feed.line',
    dedupeKey: input.dedupeKey,
    payload: {
      key: TASKLESS_FEED_KEY,
      text: input.text,
      title: input.title,
      persona: { name: 'board', role: 'board' },
      itemKey: input.itemKey,
      ...(input.actions === undefined ? {} : { actions: input.actions }),
      ...(input.segments === undefined ? {} : { segments: input.segments }),
    },
    parent: null,
    at: input.at,
  });
  return row.id;
}

const QUESTION_CHARS = 127;
const ANSWER_CHARS = 205;
const NOTE_CHARS = 200;
const TITLE_CHARS = 80;

/** Collapses whitespace and cuts by code points to `limit`, ending a cut text with `…`. */
function shorten(text: string, limit: number): string {
  const points = Array.from(text.replace(/\s+/g, ' ').trim());
  return points.length <= limit ? points.join('') : `${points.slice(0, limit - 1).join('')}…`;
}

/**
 * One line per curator answer; the key names the answer comment, so a retry adds none. None while
 * `slack.feedLines.curatorAnswer` is false.
 */
export async function enqueueCuratorAnswerLine(
  trx: Trx,
  input: {
    taskId: number;
    key: string;
    url: string;
    blockId: number;
    commentId: number;
    asker: string;
    question: string;
    answer: string;
    note?: string | undefined;
    taskTitle?: string | undefined;
    persona: Persona;
    /** `project/session` of the curator session that answered. */
    answeredBy: string;
    at: Date;
  },
): Promise<void> {
  const block = `B${String(input.blockId)}`;
  const itemKey = `curator-answer:comment:${String(input.commentId)}`;
  const note = input.note === undefined ? '' : shorten(input.note, NOTE_CHARS);
  const taskTitle = input.taskTitle === undefined ? '' : shorten(input.taskTitle, TITLE_CHARS);
  const question = shorten(input.question, QUESTION_CHARS);
  const answer = shorten(input.answer, ANSWER_CHARS);
  await insertOutbox(trx, {
    kind: 'feed.line',
    line: 'curatorAnswer',
    dedupeKey: `feed.line:${itemKey}`,
    payload: {
      key: input.key,
      text: `${block} · ${input.asker} asked: ${question} → curator answered: ${answer}`,
      title: `${input.key} ${block} answered by curator`,
      persona: input.persona,
      itemKey,
      taskId: input.taskId,
      ...(input.url === '' ? {} : { url: input.url }),
      exchange: {
        block,
        ...(taskTitle === '' ? {} : { taskTitle }),
        question,
        answer,
        ...(note === '' ? {} : { note }),
        askedBy: input.asker,
        answeredBy: input.answeredBy,
        outcome: 'unblocked',
      },
    },
    parent: null,
    at: input.at,
  });
}

/**
 * One line per event of a reviews task; `anchor` names the event, so a retry adds none. Written only
 * while the project's reviews flow is `on` and `slack.feedLines[line]` is not false. It stands for
 * no operator item, so nothing edits it.
 */
export async function enqueueReviewsLine(
  trx: Trx,
  input: {
    task: Row<'task'>;
    line: 'reviewReport' | 'reviewEnded' | 'reviewNewCommit';
    anchor: string;
    text: string;
    config: Config;
    at: Date;
  },
): Promise<void> {
  const { task, line, text, config, at } = input;
  const project = config.projects.find((entry) => entry.id === task.project);
  if (project === undefined || modeOf(project, 'reviews') !== 'on') return;
  const itemKey = `reviews:${input.anchor}`;
  const url = taskUrl(task, config);
  await insertOutbox(trx, {
    kind: 'feed.line',
    line,
    dedupeKey: `feed.line:${itemKey}`,
    payload: {
      key: task.key,
      text,
      title: `${task.key} ${text}`,
      persona: { name: 'board', role: 'board' },
      itemKey,
      taskId: task.id,
      ...(url === '' ? {} : { url }),
    },
    parent: null,
    at,
  });
}

export async function enqueueFeedEdit(
  trx: Trx,
  input: {
    itemKey: string;
    raise: number;
    lineId: number;
    key: string;
    taskId: number | null;
    /** The line's summary, struck through in the edit. */
    summary: string;
    /** The line's link; empty for a line without one. */
    url: string;
    by: ActorId;
    /** The item's board project; absent for an item of no project. */
    project?: string;
    at: Date;
  },
): Promise<number | null> {
  const row = await insertOutbox(trx, {
    kind: 'feed.line.edit',
    dedupeKey: `feed.line.edit:${input.itemKey}:${String(input.raise)}`,
    payload: {
      key: input.key,
      text: input.summary,
      persona: { name: 'board', role: 'board' },
      itemKey: input.itemKey,
      taskId: input.taskId ?? undefined,
      ...(input.url === '' ? {} : { url: input.url }),
      resolved: {
        by: input.by,
        at: input.at.toISOString(),
        ...(input.project === undefined ? {} : { project: input.project }),
      },
    },
    parent: input.lineId,
    at: input.at,
  });
  return row.id;
}

/** What a token card names: the token, and for an integration token its kind and projects. */
export function tokenCardTitle(card: z.input<typeof tokenCardPayload>): string {
  return card.kind === undefined
    ? `Operator token ${card.name}`
    : `Integration token ${card.name} (read-only): ${card.projects ?? ''}`;
}

/**
 * A token's card, written as an edit of its approval line, or of the card's own edit
 * for the revoked card, so the two go out in order. The key names the approval item.
 */
export async function enqueueTokenCard(
  trx: Trx,
  input: {
    itemId: number;
    /** The approval line, or the card edit the revoked card follows. */
    parent: number;
    card: z.input<typeof tokenCardPayload>;
    actions?: readonly Action[];
    at: Date;
  },
): Promise<number | null> {
  const revoked = input.card.revoked !== undefined;
  const row = await insertOutbox(trx, {
    kind: 'feed.line.edit',
    dedupeKey: `${tokenCardKey(input.itemId)}${revoked ? ':revoked' : ''}`,
    payload: {
      key: TASKLESS_FEED_KEY,
      text: tokenCardTitle(input.card),
      persona: { name: 'board', role: 'board' },
      itemKey: `token-card:${String(input.itemId)}`,
      tokenCard: input.card,
      ...(input.actions === undefined ? {} : { actions: input.actions }),
    },
    parent: input.parent,
    at: input.at,
  });
  return row.id;
}

/** The outbox key of the card edit of approval item `itemId`. */
export function tokenCardKey(itemId: number): string {
  return `feed.line.edit:token-card:${String(itemId)}`;
}

function payloadStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(payloadStrings);
  if (value !== null && typeof value === 'object') {
    return Object.values(value).flatMap(payloadStrings);
  }
  return [];
}

/**
 * Keeps a gateway text that looks like a secret unsent: its comment goes `post_blocked` and a
 * `post_blocked` item names the task. A blocked notice never raises another one.
 */
async function blockPost(
  trx: Trx,
  row: { kind: OutboxKind; dedupeKey: string; at: Date },
  payload: object & { key: unknown },
  rule: string,
): Promise<void> {
  // A blocked notice cannot raise another blocked notice if its own link is unsafe.
  if (
    row.kind === 'feed.line' &&
    'itemKey' in payload &&
    typeof payload.itemKey === 'string' &&
    payload.itemKey.startsWith('secret-post:')
  ) {
    return;
  }
  const commentId = 'commentId' in payload ? payload.commentId : null;
  if (typeof commentId === 'number') {
    await trx
      .updateTable('comment')
      .set({ delivery_state: 'post_blocked' })
      .where('id', '=', commentId)
      .execute();
  }
  const key = typeof payload.key === 'string' ? payload.key : 'the task';
  const safeKey = checkGatewayStrings([key]) === null ? key : 'the task';
  const taskId = 'taskId' in payload && typeof payload.taskId === 'number' ? payload.taskId : null;
  const blockId =
    'blockId' in payload && typeof payload.blockId === 'number' ? payload.blockId : null;
  const task =
    taskId === null
      ? null
      : await trx.selectFrom('task').selectAll().where('id', '=', taskId).executeTakeFirstOrThrow();
  const head = `text on ${safeKey} not sent: looks like a secret (${rule}), read `;
  // The command is code only for a real key; `board task the task` is not a command.
  const segments: FeedSegment[] | undefined =
    typeof payload.key === 'string' && safeKey === payload.key
      ? [
          { kind: 'text', text: head },
          { kind: 'code', text: `board task ${safeKey}` },
        ]
      : undefined;
  await raiseItemWith(
    trx,
    {
      itemKey: `secret-post:${createHash('sha256').update(row.dedupeKey).digest('hex')}`,
      kind: 'post_blocked',
      text: `${head}board task ${safeKey}`,
      url: task === null ? '' : taskUrl(task, scanConfig()),
      taskId,
      blockId,
      at: row.at,
      rule,
      source: row.kind,
    },
    segments === undefined
      ? enqueueFeedLine
      : (t, line) => enqueueFeedLine(t, { ...line, segments }),
  );
}

/**
 * Scans a stored gateway row's payload again before it is resent, with the rules used at
 * insert. A hit is handled as at insert (`blockPost`); the caller keeps the row unsent.
 * Returns the rule, null when clean, or `SCAN_PENDING` (the scan transaction re-runs).
 */
export async function rescanStoredPost(
  trx: Trx,
  row: { kind: OutboxKind; dedupe_key: string; payload: string },
  at: Date,
): Promise<string | null | typeof SCAN_PENDING> {
  if (row.kind === 'doorbell') return null;
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    // The sender kills an unreadable payload before it sends anything.
    return null;
  }
  if (payload === null || typeof payload !== 'object' || !('key' in payload)) return null;
  const rule = checkGatewayStrings(payloadStrings(payload));
  if (rule !== null && rule !== SCAN_PENDING) {
    await blockPost(trx, { kind: row.kind, dedupeKey: row.dedupe_key, at }, payload, rule);
  }
  return rule;
}

/**
 * Inserts a row unless its dedupe key exists; returns the row's id and whether it is new. A row
 * of an informational `line` switched off in `slack.feedLines` is not written.
 */
async function insertOutbox(
  trx: Trx,
  row: {
    kind: OutboxKind;
    line?: FeedLine;
    dedupeKey: string;
    payload: unknown;
    parent: number | null;
    at: Date;
  },
): Promise<{ id: number | null; inserted: boolean }> {
  let space: SpaceId | null = null;
  if (row.kind !== 'doorbell') {
    const payload = row.payload;
    if (payload === null || typeof payload !== 'object' || !('key' in payload)) {
      throw new Error('Invalid gateway outbox payload');
    }
    const config = scanConfig();
    // Slack off: no gateway will send the row, so it is not written. Doorbells still are.
    if (!slackConfigured(config)) return { id: null, inserted: false };
    // A switched-off line is never written, so it is never scanned either.
    if (row.line !== undefined && !config.slack.feedLines[row.line]) {
      return { id: null, inserted: false };
    }
    // Scan every payload string, including the outward text, title, name, URL and action labels.
    const rule = checkGatewayStrings(payloadStrings(payload));
    if (rule === SCAN_PENDING) return { id: null, inserted: false };
    if (rule !== null) {
      await blockPost(trx, row, payload, rule);
      return { id: null, inserted: false };
    }
    space = await rowSpace(trx, row.kind, payload, row.parent, config);
  }
  const inserted = await trx
    .insertInto('outbox')
    .values({
      kind: row.kind,
      dedupe_key: row.dedupeKey,
      // Checked by the sender before it is sent: a bad payload goes dead, not the caller's tx.
      payload: JSON.stringify(row.payload),
      state: 'pending',
      next_at: row.at.toISOString(),
      last_error: null,
      external_ref: null,
      parent_outbox_id: row.parent,
      first_attempt_at: null,
      space,
    })
    .onConflict((oc) => oc.column('dedupe_key').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (inserted !== undefined) return { id: inserted.id, inserted: true };
  const existing = await trx
    .selectFrom('outbox')
    .select('id')
    .where('dedupe_key', '=', row.dedupeKey)
    .executeTakeFirstOrThrow();
  return { id: existing.id, inserted: false };
}

/**
 * The stored space of a new gateway row, NULL for its kind's space. A feed line of a
 * reviews-flow task goes to `reviews` while that space is configured; an edit keeps its line's
 * space, so it stays in the lane of the destination the line was posted in. With
 * `slack.systemBlocksInFeed`, the open of a block the system raised goes to `feed`, or to
 * `reviews` for a reviews-flow task while that space is configured. A reply or close takes the
 * lane of the thread it posts to, as the sender aims it: a `targetConversation` registered as a
 * block thread gives that thread's space (`orchestrators` stays NULL, so operator conversations
 * keep NULL); otherwise the parent's space, since the row posts in its parent's thread; with
 * neither, the space of its block's open row.
 */
async function rowSpace(
  trx: Trx,
  kind: OutboxKind,
  payload: object,
  parent: number | null,
  config: Pick<Config, 'slack'>,
): Promise<SpaceId | null> {
  const reviewsOn = reviewsSpaceConfigured(config);
  if (kind === 'conversation.reply' || kind === 'conversation.close') {
    const ref: unknown = Reflect.get(payload, 'targetConversation');
    if (typeof ref === 'string') {
      const thread = await trx
        .selectFrom('conversation')
        .select('space')
        .where('ref', '=', ref)
        .where('purpose', '=', 'block')
        .executeTakeFirst();
      if (thread !== undefined) return thread.space === KIND_SPACE[kind] ? null : thread.space;
    }
    if (parent !== null) return parentSpace(trx, parent);
    const blockId = numberField(payload, 'blockId');
    if (blockId === null) return null;
    const opened = await trx
      .selectFrom('outbox')
      .select('space')
      .where('dedupe_key', '=', `conversation.open:block:${String(blockId)}`)
      .executeTakeFirst();
    return opened?.space ?? null;
  }
  if (kind === 'conversation.open') {
    const blockId = numberField(payload, 'blockId');
    if (!config.slack.systemBlocksInFeed || blockId === null) return null;
    const block = await trx
      .selectFrom('block')
      .leftJoin('task', 'task.id', 'block.task_id')
      .select(['block.author', 'task.flow'])
      .where('block.id', '=', blockId)
      .executeTakeFirst();
    if (block?.author !== 'system') return null;
    return block.flow === 'reviews' && reviewsOn ? 'reviews' : 'feed';
  }
  if (kind === 'feed.line.edit') return parent === null ? null : parentSpace(trx, parent);
  if (kind !== 'feed.line' || !reviewsOn) return null;
  const taskId = numberField(payload, 'taskId');
  if (taskId === null) return null;
  const task = await trx
    .selectFrom('task')
    .select('flow')
    .where('id', '=', taskId)
    .executeTakeFirst();
  return task?.flow === 'reviews' ? 'reviews' : null;
}

async function parentSpace(trx: Trx, parent: number): Promise<SpaceId | null> {
  const row = await trx
    .selectFrom('outbox')
    .select('space')
    .where('id', '=', parent)
    .executeTakeFirst();
  return row?.space ?? null;
}

function numberField(payload: object, field: 'blockId' | 'taskId'): number | null {
  const value: unknown = Reflect.get(payload, field);
  return typeof value === 'number' ? value : null;
}

async function markCommentPending(trx: Trx, commentId: number): Promise<void> {
  await trx
    .updateTable('comment')
    .set({ delivery_state: 'pending' })
    .where('id', '=', commentId)
    .execute();
}

/**
 * Writes the `conversation.open` row of a block addressed to the operator by someone else.
 * Returns the row id, or null and writes nothing for any other block, so callers may call it
 * for every new block. The text is the comment's when given, else the block's reason.
 */
export async function enqueueConversationOpen(
  trx: Trx,
  input: { blockId: number; commentId: number | null; persona: Persona; at: Date },
): Promise<number | null> {
  const block = await trx
    .selectFrom('block')
    .select(['id', 'reason', 'author', 'addressee_role', 'task_id', 'project'])
    .where('id', '=', input.blockId)
    .executeTakeFirstOrThrow();
  if (block.addressee_role !== 'operator' || block.author === 'operator') return null;
  const { key } = await blockSubject(trx, block);
  const comment =
    input.commentId === null
      ? undefined
      : await trx
          .selectFrom('comment')
          .select('text')
          .where('id', '=', input.commentId)
          .executeTakeFirstOrThrow();
  const payload: z.input<typeof openPayload> = {
    key,
    title: `${key} ${block.reason}`,
    text: comment?.text ?? block.reason,
    persona: input.persona,
    taskId: block.task_id,
    blockId: block.id,
    commentId: input.commentId,
  };
  const row = await insertOutbox(trx, {
    kind: 'conversation.open',
    dedupeKey: `conversation.open:block:${String(block.id)}`,
    payload,
    parent: null,
    at: input.at,
  });
  if (row.inserted && input.commentId !== null) await markCommentPending(trx, input.commentId);
  return row.id;
}

/**
 * A block's type and the live `conversation.open` row of its operator thread with its state, both
 * null when it has no such row; null when the block does not exist.
 */
export async function blockThread(
  trx: Trx,
  blockId: number,
): Promise<{ parent: number | null; state: OutboxState | null; blockType: BlockType } | null> {
  const row = await trx
    .selectFrom('block')
    .leftJoin('outbox', (join) =>
      join
        .on('outbox.dedupe_key', '=', `conversation.open:block:${String(blockId)}`)
        .on('outbox.state', '!=', 'dead'),
    )
    .select(['outbox.id', 'outbox.state', 'block.type'])
    .where('block.id', '=', blockId)
    .executeTakeFirst();
  return row === undefined ? null : { parent: row.id, state: row.state, blockType: row.type };
}

/** The thread an operator conversation was started in; undefined for every other block. */
async function operatorThread(trx: Trx, blockId: number): Promise<ConversationRef | undefined> {
  const row = await trx
    .selectFrom('conversation')
    .innerJoin('block', 'block.id', 'conversation.block_id')
    .select('conversation.ref')
    .where('conversation.block_id', '=', blockId)
    .where('block.addressee_spur_project', 'is not', null)
    .orderBy('conversation.created_at')
    .executeTakeFirst();
  return row === undefined ? undefined : conversationRefSchema.parse(row.ref);
}

/**
 * Writes the `conversation.reply` row of a later comment on a block whose open row exists.
 * The row waits for the thread's latest open, reply or close row, not counting rows retired as
 * Slack off (`notRetired`). Returns null and writes
 * nothing when there is no such row or it is dead: a dead thread takes no more replies. A block
 * with no open row, an operator conversation, replies in its registered thread
 * (`targetConversation`), after its earlier replies.
 */
export async function enqueueConversationReply(
  trx: Trx,
  input: { commentId: number; persona: Persona; at: Date },
): Promise<number | null> {
  const comment = await trx
    .selectFrom('comment')
    .select(['id', 'text', 'block_id', 'task_id'])
    .where('id', '=', input.commentId)
    .executeTakeFirstOrThrow();
  const blockId = comment.block_id;
  if (blockId === null) return null;
  const tail = await trx
    .selectFrom('outbox')
    .select(['id', 'state'])
    .where('kind', 'in', ['conversation.open', 'conversation.reply', 'conversation.close'])
    .where(payloadField<number>('$.blockId'), '=', blockId)
    .where(notRetired)
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  const started = await operatorThread(trx, blockId);
  if ((tail === undefined && started === undefined) || tail?.state === 'dead') return null;
  const payload: z.input<typeof replyPayload> = {
    key: (await rowSubject(trx, comment)).key,
    text: comment.text,
    persona: input.persona,
    taskId: comment.task_id,
    blockId,
    commentId: comment.id,
    ...(started === undefined ? {} : { targetConversation: started }),
  };
  const row = await insertOutbox(trx, {
    kind: 'conversation.reply',
    dedupeKey: `conversation.reply:comment:${String(comment.id)}`,
    payload,
    parent: tail?.id ?? null,
    at: input.at,
  });
  if (row.inserted) await markCommentPending(trx, comment.id);
  return row.id;
}

/**
 * Queues a close for every registered thread and for an open whose result is still unknown. With
 * `slack.closingLine` off a close carries no text, so it only marks the thread done.
 * `lateThread`, a thread first seen after its block closed, gets the only close, always with text:
 * the block's other threads were closed when it closed.
 */
export async function enqueueConversationClose(
  trx: Trx,
  input: {
    blockId: number;
    outcome: string;
    actor: ActorId;
    at: Date;
    lateThread?: ConversationRef;
  },
): Promise<void> {
  const block = await trx
    .selectFrom('block')
    .select(['id', 'task_id', 'project'])
    .where('id', '=', input.blockId)
    .executeTakeFirstOrThrow();
  const tail = await trx
    .selectFrom('outbox')
    .select(['id', 'state'])
    .where('kind', 'in', ['conversation.open', 'conversation.reply'])
    .where(payloadField<number>('$.blockId'), '=', input.blockId)
    .where(notRetired)
    .orderBy('id', 'desc')
    .executeTakeFirst();
  const open = await trx
    .selectFrom('outbox')
    .select(['id', 'state'])
    .where('kind', '=', 'conversation.open')
    .where(payloadField<number>('$.blockId'), '=', input.blockId)
    .executeTakeFirst();
  const parent = tail?.state === 'dead' ? null : (tail?.id ?? null);
  const late = input.lateThread;
  const refs =
    late === undefined
      ? (
          await trx
            .selectFrom('conversation')
            .select('ref')
            .where('block_id', '=', input.blockId)
            .execute()
        ).map((conversation) => conversationRefSchema.parse(conversation.ref))
      : [late];
  const pendingOpen =
    late === undefined && open !== undefined && open.state !== 'done' && open.state !== 'dead';
  const line = `resolved: ${input.outcome === 'archived' ? 'task archived' : input.outcome} (${input.actor})`;
  // The config is read only to decide a written row; a caller with nothing to close needs no scan.
  const lineOn =
    late !== undefined || ((refs.length > 0 || pendingOpen) && scanConfig().slack.closingLine);
  const payload = {
    key: (await blockSubject(trx, block)).key,
    text: lineOn ? line : '',
    persona: { name: 'board', role: 'board' } as const,
    taskId: block.task_id,
    blockId: block.id,
    commentId: null,
  };
  for (const ref of refs) {
    const hash = createHash('sha256').update(ref).digest('hex');
    await insertOutbox(trx, {
      kind: 'conversation.close',
      dedupeKey: `conversation.close:block:${String(block.id)}:ref:${hash}`,
      payload: { ...payload, targetConversation: ref },
      parent,
      at: input.at,
    });
  }
  if (pendingOpen) {
    await insertOutbox(trx, {
      kind: 'conversation.close',
      dedupeKey: `conversation.close:block:${String(block.id)}:pending:${String(open.id)}`,
      payload,
      parent: tail?.state === 'dead' ? open.id : (tail?.id ?? open.id),
      at: input.at,
    });
  }
  await trx
    .updateTable('conversation')
    .set({ state: 'closed', closed_at: input.at.toISOString() })
    .where('block_id', '=', input.blockId)
    .where('state', '=', 'open')
    .execute();
}

/**
 * Posts one board line in a thread the operator started that opened nothing, such as the list of
 * valid addressees. It names no block or comment; each thread gets it once.
 */
export async function enqueueConversationNotice(
  trx: Trx,
  input: { conversation: ConversationRef; text: string; at: Date },
): Promise<void> {
  const hash = createHash('sha256').update(input.conversation).digest('hex');
  const payload: z.input<typeof noticePayload> = {
    key: 'board',
    text: input.text,
    persona: { name: 'board', role: 'board' },
    targetConversation: input.conversation,
  };
  await insertOutbox(trx, {
    kind: 'conversation.notice',
    dedupeKey: `conversation.notice:ref:${hash}`,
    payload,
    parent: null,
    at: input.at,
  });
}
