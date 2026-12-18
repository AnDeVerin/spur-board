import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Banner,
  Button,
  focusRing,
  Icon,
  quiet,
  KeyValueBox,
  Modal,
  Skeleton,
  TabPanel,
  Tabs,
} from '../ds/index.ts';
import type { BoardConfig, BoardData, BoardTask, HistoryState, TaskState } from './data.ts';
import { KeepReadingPlace } from './KeepReadingPlace.tsx';
import { TaskBlock } from './TaskBlock.tsx';
import { TaskWrite } from './TaskWrite.tsx';
import { TaskHistory } from './TaskHistory.tsx';
import { TaskMove } from './MoveForm.tsx';
import { TaskTurn } from './TaskTurn.tsx';
import { TaskApprovals } from './TaskApprovals.tsx';
import { TaskWait } from './TaskWait.tsx';
import { TaskSection, TaskSectionsProvider, type TaskSections } from './TaskSection.tsx';
import type { BoardColumns } from './columns-data.ts';
import { ReviewOverview } from './ReviewOverview.tsx';
import { isRequest, requestHeader, requestLink } from './review-task-model.ts';
import { isReviewRow, requestRef, sameRef } from './reviews.ts';
import { isDevColumn, mirrorRefusal, shortKey, type BoardColumnConfig } from './model.ts';
import {
  actorDisplayName,
  age,
  linkChips,
  type LinkChip,
  newestFirst,
  submissionSummary,
  timeInColumn,
  whyRows,
  whySummary,
} from './task-model.ts';
import styles from './TaskView.module.css';
import cardStyles from './Card.module.css';
import type { BoardRow } from './model.ts';

const TABS_ID = 'task-tabs';
const tabs = (now: string) => [
  { value: 'now', label: now },
  { value: 'history', label: 'History' },
];

/** The ticket title line: a skeleton until `status.get` settles, none without a held row. */
export type TaskTitle = { state: 'loading' } | { state: 'ready'; text: string } | { state: 'none' };

/**
 * The task view: a modal with the short key, `<column> · <time in column>` and the Now and
 * History tabs. Now holds links, Why, blocks and comments; on a review request it is Overview
 * (`ReviewOverview`), with the wait, turn, blocks and comments below. History lists journal
 * events and reads only while shown. Key it by the task key so state resets for another task; each
 * section starts in the open or closed state `sections` keeps for every task.
 */
export function TaskView({
  task,
  history,
  title,
  row,
  columns,
  spurUiOrigin,
  ticketBrowseBase,
  now,
  statusReadAt,
  offline,
  onClose,
  onRetry,
  onHistory,
  onRetryHistory,
  config,
  unavailable,
  notice,
  answerIntent,
  followUpIntent,
  commentIntent,
  submitTurnIntent,
  returnTurnIntent,
  endWaitIntent,
  takeOverIntent,
  roundAsks,
  reviewUnavailable,
  described,
  drafts,
  refreshTask,
  moveIntent,
  moveUnavailable,
  sections,
}: {
  task: TaskState;
  history: HistoryState | undefined;
  config: BoardConfig | undefined;
  unavailable: string | undefined;
  /** A board banner the view repeats on both tabs, since the board behind it is inert. */
  notice: ReactNode;
  answerIntent: BoardData['answerIntent'];
  followUpIntent: BoardData['followUpIntent'];
  commentIntent: BoardData['commentIntent'];
  submitTurnIntent: BoardData['submitTurnIntent'];
  returnTurnIntent: BoardData['returnTurnIntent'];
  endWaitIntent: BoardData['endWaitIntent'];
  takeOverIntent: BoardData['takeOverIntent'];
  roundAsks: BoardData['roundAsks'];
  /** Why the actions of a review request cannot be sent now; undefined while they can. */
  reviewUnavailable: string | undefined;
  /** `columns.describe` of the chosen project, which names the reviews columns. */
  described: BoardColumns | undefined;
  drafts: BoardData['drafts'];
  refreshTask: BoardData['refreshTask'];
  moveIntent: BoardData['moveIntent'];
  /** Why moves cannot be sent now; undefined while they can. */
  moveUnavailable: string | undefined;
  sections: TaskSections;
  title: TaskTitle;
  row: BoardRow | undefined;
  /** Enabled columns of the task's project in `config.get` order, with their group. */
  columns: readonly BoardColumnConfig[];
  /** `config.get` `web.spurUiOrigin`: session chips link there; null keeps them plain. */
  spurUiOrigin: string | null;
  /** Jira browse base of the task's own configured project; null keeps its chip plain. */
  ticketBrowseBase: string | null;
  now: number;
  /** Last good status read (`lastGoodAt`): the header's time in column counts to it, as cards do. */
  statusReadAt: number | undefined;
  /** Live updates are lost: the board banner says so, so kept data shows no modal banner. */
  offline: boolean;
  onClose: () => void;
  onRetry: () => void;
  onHistory: (shown: boolean) => void;
  onRetryHistory: () => void;
}) {
  const [tab, setTab] = useState('now');
  // The Turn section's re-read after a write has not answered: Why names no holder either.
  const [turnStale, setTurnStale] = useState(false);
  const historyShown = tab === 'history';
  useEffect(() => {
    if (!historyShown) return;
    onHistory(true);
    return () => {
      onHistory(false);
    };
  }, [historyShown, onHistory]);
  const { value } = task;
  const key = value?.task.key ?? task.key;
  // A request opened from the board is known by its row before `task.get` answers.
  const request = value === undefined ? row !== undefined && isReviewRow(row) : isRequest(value);
  const header =
    value === undefined
      ? undefined
      : request
        ? requestHeader(value, row, described, statusReadAt)
        : {
            column: value.task.column.toUpperCase(),
            time: timeInColumn(value.task.column, row, statusReadAt),
          };
  const detail =
    header === undefined ? undefined : (
      <>
        {' · '}
        <span className={styles.columnName}>{header.column}</span>
        {header.time !== undefined && (
          <>
            {' · '}
            <span className={styles.duration}>{header.time}</span>
          </>
        )}
      </>
    );
  const failed = task.state === 'failed' || task.retrying;
  // On a request "Open on GitHub" stands for its own pull request's chip.
  const own = value !== undefined && request ? requestLink(value, row) : null;
  const chips =
    value === undefined
      ? []
      : linkChips(
          own === null
            ? value.links
            : value.links.filter(
                ({ kind, ref }) => kind !== 'pr' || !sameRef(ref, requestRef(value.task)),
              ),
          key,
          spurUiOrigin,
          ticketBrowseBase,
          row,
        );
  // Another Backlog part to move an active Backlog task to; Todo-group columns are adjacent.
  // A move into or out of a mirrored part is refused; its button stays, disabled.
  const todo = columns.filter(({ group }) => group === 'todo');
  const parts = todo.map(({ id }) => id);
  // A reviews task's column, Done included, is in no Todo-group part: it gets no move controls.
  const column = value?.task.column;
  const from = column !== undefined && isDevColumn(column) ? column : undefined;
  const moves =
    from !== undefined && value?.task.membership !== 'archived' && parts.includes(from)
      ? parts
          .filter((part) => part !== from)
          .map((id) => ({ id, refusal: mirrorRefusal(todo, from, id) }))
      : [];
  return (
    <TaskSectionsProvider value={sections}>
      <Modal
        open
        onClose={onClose}
        title={<span title={key}>{shortKey(key)}</span>}
        detail={detail}
        actions={
          <Tabs
            id={TABS_ID}
            label="Task view"
            tabs={tabs(request ? 'Overview' : 'Now')}
            value={tab}
            onChange={setTab}
          />
        }
      >
        {notice}
        <TabPanel tabsId={TABS_ID} value={tab}>
          {/* Keep drafts and intent guards for this modal's lifetime, including on History. */}
          <div hidden={tab !== 'now'}>
            {task.state === 'missing' ? (
              <p className={styles.note}>Task not found.</p>
            ) : (
              <>
                {failed && !(offline && value !== undefined) && (
                  <Banner
                    variant="error"
                    icon="x"
                    action={
                      <Button busy={task.retrying} onClick={onRetry}>
                        {task.retrying ? 'Retrying' : 'Retry'}
                      </Button>
                    }
                  >
                    Could not load the task.
                  </Banner>
                )}
                {request && value !== undefined ? (
                  <ReviewOverview
                    value={value}
                    row={row}
                    pending={title.state === 'loading'}
                    now={now}
                    shown={tab === 'now'}
                    unavailable={reviewUnavailable}
                    takeOverIntent={takeOverIntent}
                    roundAsks={roundAsks}
                    links={chips.length > 0 ? <LinkChips chips={chips} /> : null}
                  />
                ) : (
                  <div className={`${quiet} ${styles.top ?? ''}`}>
                    {title.state === 'loading' ? (
                      <Skeleton widths={[60]} />
                    ) : (
                      title.state === 'ready' && <h2 className={styles.title}>{title.text}</h2>
                    )}
                    {value === undefined
                      ? task.state === 'loading' && <Skeleton />
                      : chips.length > 0 && (
                          <div className={styles.links}>
                            <LinkChips chips={chips} />
                          </div>
                        )}
                    {value !== undefined && from !== undefined && moves.length > 0 && (
                      <TaskMove
                        taskKey={value.task.key}
                        name={shortKey(key)}
                        from={from}
                        parts={moves}
                        moveIntent={moveIntent}
                        unavailable={moveUnavailable}
                      />
                    )}
                  </div>
                )}
                {value !== undefined && (
                  <TaskWait
                    turn={value.turn}
                    now={now}
                    stale={turnStale}
                    endWaitIntent={endWaitIntent}
                    refreshTask={refreshTask}
                    unavailable={unavailable}
                  />
                )}
                {value !== undefined && (
                  <TaskSection id="why" title="Why it is here" summary={whySummary(value)}>
                    <KeyValueBox rows={whyRows(value, columns, now, turnStale)} />
                  </TaskSection>
                )}
                {value !== undefined && (
                  <TaskTurn
                    value={value}
                    taskKey={task.key}
                    row={row}
                    columns={columns}
                    config={config}
                    now={now}
                    unavailable={unavailable}
                    submitTurnIntent={submitTurnIntent}
                    returnTurnIntent={returnTurnIntent}
                    onStale={setTurnStale}
                  />
                )}
                {value !== undefined && <TaskApprovals links={value.links} />}
                {/* A request shows no submission section until one is accepted. */}
                {value?.submission !== undefined && !(request && value.submission === null) && (
                  <TaskSection
                    id="submission"
                    defaultOpen={false}
                    title="Latest submission"
                    summary={submissionSummary(value.submission)}
                  >
                    <div className={styles.submission}>
                      <KeyValueBox
                        rows={
                          value.submission === null
                            ? [{ key: 'No submissions yet' }]
                            : [
                                { key: 'Column', value: value.submission.column },
                                { key: 'Time', value: value.submission.at },
                                { key: 'SHA', value: value.submission.sha },
                                { key: 'Basis', value: value.submission.basis },
                                ...(value.submission.from === null
                                  ? []
                                  : [{ key: 'Source SHA', value: value.submission.from }]),
                                ...(value.submission.testedOrigin === null
                                  ? []
                                  : [
                                      {
                                        key: 'Tested origin SHA',
                                        value: value.submission.testedOrigin,
                                      },
                                    ]),
                                ...(value.submission.reason === null
                                  ? []
                                  : [{ key: 'Reason', value: value.submission.reason }]),
                                { key: 'Pending', value: value.submission.pending ? 'Yes' : 'No' },
                                { key: 'Voided', value: value.submission.voided ? 'Yes' : 'No' },
                              ]
                        }
                      />
                    </div>
                  </TaskSection>
                )}
                {value !== undefined && (
                  <KeepReadingPlace>
                    <TaskDiscussion
                      value={value}
                      hideEmptyBlocks={request}
                      taskKey={task.key}
                      config={config}
                      now={now}
                      unavailable={
                        value.task.membership === 'archived'
                          ? 'This task is archived. Answers and comments cannot be sent.'
                          : unavailable
                      }
                      answerIntent={answerIntent}
                      followUpIntent={followUpIntent}
                      commentIntent={commentIntent}
                      drafts={drafts}
                      refreshTask={refreshTask}
                    />
                  </KeepReadingPlace>
                )}
              </>
            )}
          </div>
          {historyShown && (
            <div role="region" aria-label="History">
              {task.state === 'missing' || history?.state === 'missing' ? (
                <p className={styles.note}>Task not found.</p>
              ) : (
                <TaskHistory history={history} offline={offline} onRetry={onRetryHistory} />
              )}
            </div>
          )}
        </TabPanel>
      </Modal>
    </TaskSectionsProvider>
  );
}

/** The task's link chips: a link has no id of its own, so its position in the list keys it. */
function LinkChips({ chips }: { chips: readonly LinkChip[] }) {
  return chips.map((chip, index) =>
    chip.href === null ? (
      <span
        key={index}
        className={`${cardStyles.cell ?? ''} ${cardStyles.standalone ?? ''} ${styles.link ?? ''}`}
        data-kind={chip.kind}
        title={chip.text}
      >
        <Icon name={chip.icon} />
        <span className={styles.linkText}>{chip.text}</span>
      </span>
    ) : (
      <a
        key={index}
        className={`${cardStyles.cell ?? ''} ${cardStyles.standalone ?? ''} ${styles.link ?? ''} ${focusRing}`}
        data-kind={chip.kind}
        href={chip.href}
        aria-label={chip.label}
        title={chip.text}
        target="_blank"
        rel="noopener noreferrer"
      >
        <Icon name={chip.icon} />
        <span className={styles.linkText}>{chip.text}</span>
      </a>
    ),
  );
}

function TaskDiscussion({
  value,
  hideEmptyBlocks,
  taskKey,
  config,
  now,
  unavailable,
  answerIntent,
  followUpIntent,
  commentIntent,
  drafts,
  refreshTask,
}: {
  value: BoardTask;
  /** A request shows Blocks only once it has one, open or closed. */
  hideEmptyBlocks: boolean;
  taskKey: string;
  config: BoardConfig | undefined;
  now: number;
  unavailable: string | undefined;
  answerIntent: BoardData['answerIntent'];
  followUpIntent: BoardData['followUpIntent'];
  commentIntent: BoardData['commentIntent'];
  drafts: BoardData['drafts'];
  refreshTask: BoardData['refreshTask'];
}) {
  const name = (actor: string) => actorDisplayName(actor, config);
  const blocks = newestFirst(value.blocks).sort(
    (a, b) => Number(b.state === 'open') - Number(a.state === 'open'),
  );
  const comments = newestFirst(value.comments.filter((comment) => comment.block === null));
  const metadata = (author: string, at: string) => `${name(author)} · ${age(at, now)}`;
  // Blocks whose follow-up was opened: their answer's "Answer sent." line gives way to it.
  const [followed, setFollowed] = useState<ReadonlySet<string>>(new Set());
  // The operator's own comment comes into view once a re-read shows it, by the smallest scroll:
  // none when it is in view already, when History or a folded section hides it, or when the
  // operator has gone on to another control. A click in the panel focuses a box around the item.
  const [sent, setSent] = useState<string>();
  const sentItem = useRef<HTMLElement>(null);
  const commentForm = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const item = sentItem.current;
    const focused = document.activeElement;
    const elsewhere = focused && !focused.contains(item) && !commentForm.current?.contains(focused);
    if (item?.closest('[hidden]') === null && !elsewhere) item.scrollIntoView({ block: 'nearest' });
  }, [sent]);
  return (
    <>
      {!(hideEmptyBlocks && blocks.length === 0) && (
        <TaskSection
          id="blocks"
          title="Blocks"
          count={blocks.length}
          summary={`${String(blocks.filter((block) => block.state === 'open').length)} open`}
        >
          {blocks.length === 0 ? (
            <div className={styles.items}>
              <p className={styles.empty}>No blocks on this task.</p>
            </div>
          ) : (
            <div className={styles.blocks}>
              {blocks.map((block) => (
                <TaskBlock
                  key={block.id}
                  block={block}
                  replies={value.comments.filter((comment) => comment.block === block.id)}
                  name={name}
                  now={now}
                  unavailable={unavailable}
                  taskKey={taskKey}
                  superseded={followed.has(block.id)}
                  onFollowOpen={() => {
                    setFollowed((ids) => new Set(ids).add(block.id));
                  }}
                  answerIntent={answerIntent}
                  followUpIntent={followUpIntent}
                  drafts={drafts}
                  refreshTask={refreshTask}
                />
              ))}
            </div>
          )}
        </TaskSection>
      )}
      <TaskSection id="comments" title="Comments" count={comments.length}>
        <div className={styles.items}>
          <div ref={commentForm} className={`${quiet} ${styles.item ?? ''}`}>
            <TaskWrite
              label="Comment"
              kind="comment"
              unavailable={unavailable}
              createIntent={(text) => commentIntent(taskKey, text)}
              onSent={setSent}
              refreshTask={refreshTask}
              drafts={drafts}
              draftId={JSON.stringify(['comment', taskKey, null])}
            />
          </div>
          {comments.length === 0 && <p className={styles.empty}>No comments on this task.</p>}
          {comments.map((comment) => (
            <article
              key={comment.id}
              ref={comment.id === sent ? sentItem : undefined}
              className={`${quiet} ${styles.item ?? ''}`}
            >
              <div className={styles.metadata}>
                {comment.id} · {metadata(comment.author, comment.at)}
              </div>
              <p className={styles.text}>{comment.text}</p>
            </article>
          ))}
        </div>
      </TaskSection>
    </>
  );
}
