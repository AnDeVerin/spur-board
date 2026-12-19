// One task comment of the task view: who still has to read it, as `task.get` says, and the
// operator's control to mark it as read.
import {
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import { Banner, Button, Chip, focusRing, quiet } from '../ds/index.ts';
import { ProblemError } from '../lib/api.ts';
import type { BoardData, BoardTask } from './data.ts';
import { BoardUnavailableError } from './intents.ts';
import { age } from './task-model.ts';
import { REREAD_LIMIT_MS } from './turn-model.ts';
import cardStyles from './Card.module.css';
import styles from './TaskView.module.css';

type Comment = BoardTask['comments'][number];

/** The last press of the control and how far it got, for the revision it was made on. */
type Press = { revision: number } & (
  | { phase: 'sending' }
  /** Acknowledged; the read after it runs. */
  | { phase: 'confirming' }
  /** Acknowledged, but the read after it failed or outlasted its limit. */
  | { phase: 'unshown' }
  /** The read of **Refresh task** runs. */
  | { phase: 'refreshing' }
  /** Refused, as the comment has a newer revision than the one shown. */
  | { phase: 'stale'; reread: 'running' | 'failed' | 'done' }
  /** `lost`: no answer came, so the line about the unavailable board can stand for it. */
  | { phase: 'failed'; message: string; lost: boolean }
);

/**
 * A task comment under a line that says `new` and who it waits for, or `read`; neither when
 * `unreadBy` is absent. While it waits for the operator the line ends with **Mark as read**, the
 * only thing that acknowledges it. One press sends one ack and stays busy until the task is
 * re-read or `REREAD_LIMIT_MS` passes; then **Refresh task** re-reads and never acks again. A
 * control that goes away or is disabled while it holds focus hands it to the comment.
 */
export function TaskComment({
  ref,
  comment,
  name,
  now,
  unavailable,
  readCommentIntent,
  refreshTask,
}: {
  ref: Ref<HTMLElement | null> | undefined;
  comment: Comment;
  name: (actor: string) => string;
  now: number;
  /** Why writes cannot be sent now; undefined while they can. */
  unavailable: string | undefined;
  readCommentIntent: BoardData['readCommentIntent'];
  refreshTask: BoardData['refreshTask'];
}) {
  const { id, revision, unreadBy } = comment;
  const article = useRef<HTMLElement>(null);
  useImperativeHandle<HTMLElement | null, HTMLElement | null>(ref, () => article.current);
  const metaId = useId();
  const messageId = useId();
  const mounted = useRef(true);
  // The latest re-read's timer, for the unmount cleanup only.
  const deadline = useRef<ReturnType<typeof setTimeout>>(undefined);
  // One intent per revision: a retry reuses its key.
  const intent = useRef<{ revision: number; write: ReturnType<BoardData['readCommentIntent']> }>(
    undefined,
  );
  const [press, setPress] = useState<Press>();
  // The revision the operator's own ack was confirmed for.
  const [acked, setAcked] = useState<number>();
  const [focused, setFocused] = useState(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(deadline.current);
    };
  }, []);
  useLayoutEffect(() => {
    if (focused) article.current?.focus({ preventScroll: true });
  }, [focused]);

  const toOperator = unreadBy?.includes('operator') ?? false;
  // What a press left behind goes with the control: a later edit starts with a fresh one.
  if (!toOperator && press !== undefined) setPress(undefined);

  /** Moves on from `from`, unless another press or the end of the control came in between. */
  const step = (from: Press, to: Press | undefined) => {
    setPress((current) => (current === from ? to : current));
  };
  const reread = () =>
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        resolve(false);
      }, REREAD_LIMIT_MS);
      deadline.current = timer;
      void refreshTask().then((read) => {
        clearTimeout(timer);
        resolve(read);
      });
    });
  const showRead = async (from: Press, phase: 'confirming' | 'refreshing') => {
    const running: Press = { revision: from.revision, phase };
    step(from, running);
    const read = await reread();
    step(running, read ? undefined : { revision: from.revision, phase: 'unshown' });
  };
  const refused = async (from: Press, cause: unknown) => {
    // Nothing was sent, and the line about the unavailable board says why.
    if (cause instanceof BoardUnavailableError) {
      step(from, undefined);
      return;
    }
    if (cause instanceof ProblemError && cause.code === 'stale_comment_revision') {
      const running: Press = { revision: from.revision, phase: 'stale', reread: 'running' };
      step(from, running);
      const read = await reread();
      step(running, { ...running, reread: read ? 'done' : 'failed' });
      return;
    }
    // Only daemon problems have operator-facing text.
    const answered = cause instanceof ProblemError;
    const message = answered ? cause.message : 'the request failed.';
    step(from, { revision: from.revision, phase: 'failed', message, lost: !answered });
    // The comment may no longer be the operator's to read.
    if (answered) await refreshTask();
  };
  const markRead = () => {
    if (intent.current?.revision !== revision)
      intent.current = { revision, write: readCommentIntent(id, revision) };
    const sending: Press = { revision, phase: 'sending' };
    setPress(sending);
    intent.current.write.run().then(
      () => {
        if (!mounted.current) return;
        setAcked(revision);
        void showRead(sending, 'confirming');
      },
      (cause: unknown) => {
        if (mounted.current) void refused(sending, cause);
      },
    );
  };

  // A press on an older revision keeps at most its banner: the control is for the text shown.
  const current = press?.revision === revision ? press : undefined;
  const refreshing = current?.phase === 'refreshing';
  const confirmed = refreshing || current?.phase === 'unshown';
  const marking =
    current?.phase === 'sending' ||
    current?.phase === 'confirming' ||
    (current?.phase === 'stale' && current.reread === 'running');
  const disabled = !confirmed && unavailable !== undefined;
  let error: string | undefined;
  if (press?.phase === 'stale')
    error = `This comment changed. Read it again, then mark it as read.${
      current?.phase === 'stale' && current.reread === 'failed'
        ? ' Could not refresh the task.'
        : ''
    }`;
  else if (press?.phase === 'failed' && !(press.lost && unavailable !== undefined))
    error = `Could not mark the comment as read: ${press.message}`;

  return (
    <article
      ref={article}
      className={`${quiet} ${styles.item ?? ''} ${focusRing}`}
      aria-labelledby={metaId}
      tabIndex={focused ? -1 : undefined}
      onBlur={(event) => {
        if (event.target === event.currentTarget) setFocused(false);
      }}
    >
      <div className={styles.metadata}>
        {unreadBy !== undefined &&
          (unreadBy.length > 0 ? (
            <Chip tone={toOperator ? 'you' : 'default'}>new</Chip>
          ) : (
            <span>read</span>
          ))}
        <span id={metaId}>
          {id} · {name(comment.author)} · <span className={styles.age}>{age(comment.at, now)}</span>
        </span>
        {unreadBy !== undefined && unreadBy.length > 0 && (
          <span>waiting for {unreadBy.map(name).join(', ')}</span>
        )}
        {toOperator && (
          <ReadControl
            disabled={disabled}
            busy={marking || refreshing}
            describedBy={disabled ? `${metaId} ${messageId}` : metaId}
            onClick={() => {
              if (confirmed) void showRead(current, 'refreshing');
              else markRead();
            }}
            onFocusLost={() => {
              setFocused(true);
            }}
          >
            {confirmed
              ? refreshing
                ? 'Refreshing task'
                : 'Refresh task'
              : marking
                ? 'Marking as read'
                : 'Mark as read'}
          </ReadControl>
        )}
      </div>
      {toOperator && disabled && (
        <p id={messageId} className={styles.message}>
          Cannot mark as read while the board is unavailable.
        </p>
      )}
      {toOperator && confirmed && (
        <p role="status" className={styles.message}>
          Marked as read. {refreshing ? 'Refreshing task…' : 'Could not refresh the task.'}
        </p>
      )}
      {toOperator && error !== undefined && (
        <Banner variant="error" icon="x">
          {error}
        </Banner>
      )}
      <p className={styles.text}>{comment.text}</p>
      {/* Always there, so its text is announced although the control goes at the same moment. */}
      <p role="status" className={cardStyles.hidden}>
        {acked === revision && unreadBy?.length === 0 ? 'Marked as read.' : ''}
      </p>
    </article>
  );
}

/** The button at the end of the line; `onFocusLost` hears that it left or was disabled in focus. */
function ReadControl({
  disabled,
  busy,
  describedBy,
  onClick,
  onFocusLost,
  children,
}: {
  disabled: boolean;
  busy: boolean;
  describedBy: string;
  onClick: () => void;
  onFocusLost: () => void;
  children: ReactNode;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const lost = useRef(onFocusLost);
  useLayoutEffect(() => {
    const element = box.current;
    const handOver = lost.current;
    return () => {
      if (element?.contains(document.activeElement)) handOver();
    };
  }, []);
  useLayoutEffect(() => {
    if (disabled && box.current?.contains(document.activeElement)) lost.current();
  }, [disabled]);
  return (
    <span ref={box} className={styles.status}>
      <Button disabled={disabled} busy={busy} describedBy={describedBy} onClick={onClick}>
        {children}
      </Button>
    </span>
  );
}
