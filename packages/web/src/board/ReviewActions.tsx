// Take over and New round of a review request: why each is off, the buttons and the open form.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, focusRing, FormRow, TextArea } from '../ds/index.ts';
import { ProblemError } from '../lib/api.ts';
import type { BoardData, BoardTask } from './data.ts';
import { BoardUnavailableError } from './intents.ts';
import type { BoardRow } from './model.ts';
import {
  actionHints,
  heldInDone,
  newRoundForm,
  roundAnswerText,
  sentences,
  takeOverForm,
  type RoundAnswer,
  type TextPart,
} from './review-task-model.ts';
import styles from './ReviewActions.module.css';

type Form = 'take' | 'round';
type Intent = ReturnType<BoardData['takeOverIntent']>;

const MAX = 20_000;
const TOO_LONG = 'Reason must be 20,000 characters or fewer.';
const TAKEN = 'Taken over.';
const AGAIN = 'Sends the same request again, not one for another round.';
const FAILED = 'The request failed. Send again to retry.';

/**
 * The codes of the review handlers. They run after the look-up of the key, so their refusal tells
 * that no earlier send of it wrote anything; every other code is given before that or tells nothing.
 */
const REFUSED: ReadonlySet<string> = new Set(['not_found', 'task_archived', 'review_not_allowed']);

/** Only the daemon's hint and the refusal to send have operator-facing text. */
const failureText = (cause: unknown) =>
  cause instanceof ProblemError
    ? cause.hint
    : cause instanceof BoardUnavailableError
      ? cause.message
      : FAILED;

const NoteText = ({ parts }: { parts: readonly TextPart[] }) =>
  parts.map((part, index) =>
    typeof part === 'string' ? (
      part
    ) : part.kind === 'sha' ? (
      <code key={index} className={styles.sha}>
        {part.text}
      </code>
    ) : (
      <b key={index}>{part.text}</b>
    ),
  );

/** Why one action is off, one line per reason; its button is described by `id`. */
const Hint = ({ id, title, reasons }: { id: string; title: string; reasons: string[] }) =>
  reasons.length > 0 && (
    <div id={id} className={styles.hint}>
      <p>{title}</p>{' '}
      <ul>
        {reasons.map((reason) => (
          <li key={reason}>{reason} </li>
        ))}
      </ul>
    </div>
  );

/**
 * The operator's two actions. One form is open at a time and nothing is sent without it. Escape
 * closes the form before the view, and focus goes back to its button; a button that is off, or
 * turns off while it has focus, leaves focus on the actions region, never on the page. While a
 * write runs the form stays, so its refusal is always shown.
 */
export function ReviewActions({
  value,
  row,
  shown,
  unavailable,
  takeOverIntent,
  newRoundIntent,
}: {
  value: BoardTask;
  row: BoardRow | undefined;
  /** Overview shows: on History, Escape belongs to the view. */
  shown: boolean;
  /** Why the board cannot send an action now; undefined while it can. */
  unavailable: string | undefined;
  takeOverIntent: BoardData['takeOverIntent'];
  newRoundIntent: BoardData['newRoundIntent'];
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [reason, setReason] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  // A send of this request has no readable answer and nothing since told what became of it: it may
  // have been written, so a retry repeats it.
  const [unanswered, setUnanswered] = useState(false);
  const [done, setDone] = useState<'taken' | RoundAnswer | null>(null);
  // One intent per form and reason text, so a retry of the same text keeps its key.
  const intent = useRef<{ text: string; value: Intent } | undefined>(undefined);
  // The answer to New round. A ref, not a variable of one send: a retry reuses the first intent.
  const answer = useRef<Omit<RoundAnswer, 'already'> | undefined>(undefined);
  // The rounds known when that request was first sent: an answer naming one of them opened none.
  const known = useRef<ReadonlySet<string>>(new Set());
  // The button here that holds focus; one that turns off loses focus without a blur event of its
  // own.
  const held = useRef<HTMLButtonElement | null>(null);
  // The form whose button takes focus once the form is gone.
  const back = useRef<Form | null>(null);
  const hints = actionHints(value, row);
  const off = { take: hints.take.length > 0, round: hints.round.length > 0 };
  const opener = (name: Form) =>
    root.current?.querySelector<HTMLElement>(`[data-action="${name}"]`);

  const close = (focus: boolean) => {
    back.current = focus ? form : null;
    intent.current = undefined;
    setForm(null);
    setReason('');
    setError(undefined);
    setUnanswered(false);
  };
  useLayoutEffect(() => {
    if (form === 'take') root.current?.querySelector('textarea')?.focus();
  }, [form]);
  useLayoutEffect(() => {
    const name = back.current;
    if (form !== null || name === null) return;
    back.current = null;
    const button = opener(name)?.querySelector('button');
    if (button && !button.disabled) button.focus();
    else root.current?.focus();
  }, [form]);
  useLayoutEffect(() => {
    const button = held.current;
    if (button?.disabled !== true) return;
    held.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body || active === button) root.current?.focus();
    // `sending` too: a busy button is not disabled, so it turns off only when the send ends.
  }, [off.take, off.round, unavailable, sending]);
  useEffect(() => {
    if (form === null || !shown) return;
    // Runs before the layer's own listener on the window, which leaves a handled event alone.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.key !== 'Escape') return;
      event.preventDefault();
      if (!sending) close(true);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  });

  const open = (name: Form) => {
    if (sending) return;
    if (form === name) {
      close(true);
      return;
    }
    close(false);
    setDone(null);
    setForm(name);
  };
  const send = (name: Form, create: () => Intent, text: string, success: () => typeof done) => {
    if (sending || unavailable !== undefined || off[name]) return;
    if (intent.current?.text !== text) intent.current = { text, value: create() };
    setSending(true);
    setError(undefined);
    intent.current.value.run().then(
      () => {
        const active = document.activeElement;
        setSending(false);
        // Focus the operator moved elsewhere meanwhile stays there.
        close(
          active === null || active === document.body || root.current?.contains(active) === true,
        );
        setDone(success());
      },
      (cause: unknown) => {
        setSending(false);
        // `unexpected` (HTTP 500) leaves open what was written. Another refusal, or a send the
        // board never made, says nothing about an earlier send.
        if (cause instanceof ProblemError) {
          if (cause.code === 'unexpected') setUnanswered(true);
          else if (REFUSED.has(cause.code)) setUnanswered(false);
        } else if (!(cause instanceof BoardUnavailableError)) setUnanswered(true);
        setError(failureText(cause));
      },
    );
  };
  const take = () => {
    if (reason.trim() === '') return;
    if (reason.length > MAX) {
      setError(TOO_LONG);
      return;
    }
    send(
      'take',
      () => takeOverIntent(value.task.key, reason),
      reason,
      () => 'taken',
    );
  };
  const round = newRoundForm(value, row);
  const startRound = () => {
    if (!unanswered && !sending)
      known.current = new Set(value.rounds?.map(({ turn }) => turn) ?? []);
    send(
      'round',
      () =>
        newRoundIntent(value.task.key, ({ turn, queued }) => {
          answer.current = { turn, queued };
        }),
      '',
      () =>
        answer.current === undefined
          ? null
          : { ...answer.current, already: known.current.has(answer.current.turn) },
    );
  };

  // Why the open form cannot be sent any more; its typed reason stays.
  const ended = form === null || sending ? [] : hints[form];
  const endedId = `${id}-ended`;
  const said =
    done === null
      ? ''
      : done === 'taken'
        ? sentences(TAKEN, heldInDone(row))
        : roundAnswerText(value, done);

  const action = (name: Form, label: string) => (
    <span data-action={name}>
      <Button
        disabled={off[name]}
        expanded={form === name}
        controls={form === name ? `${id}-form` : undefined}
        describedBy={off[name] ? `${id}-${name}` : undefined}
        onClick={() => {
          open(name);
        }}
      >
        {label}
      </Button>
    </span>
  );
  const buttons = (submit: ReactNode) => (
    <div className={styles.buttons}>
      {submit}
      <Button
        disabled={sending}
        onClick={() => {
          close(true);
        }}
      >
        Cancel
      </Button>
    </div>
  );
  const takeOver = takeOverForm(value, row);
  const noteId = `${id}-note`;
  const suffix = unavailable === undefined ? '' : ` ${unavailable}`;
  return (
    <div
      ref={root}
      className={`${styles.actions ?? ''} ${focusRing}`}
      role="group"
      aria-label="Actions"
      tabIndex={-1}
      onFocus={(event) => {
        if (event.target instanceof HTMLButtonElement) held.current = event.target;
      }}
      onBlur={() => {
        if (held.current?.disabled !== true) held.current = null;
      }}
    >
      <Hint id={`${id}-round`} title="New round is off:" reasons={hints.round} />
      <Hint id={`${id}-take`} title="Take over is off:" reasons={hints.take} />
      <div>
        <div className={styles.buttons}>
          {action('take', hints.yours ? 'Yours' : 'Take over…')}
          {action('round', 'New round…')}
        </div>
        <p role="status" className={styles.status}>
          {said}
        </p>
      </div>
      {form !== null && (
        <form
          id={`${id}-form`}
          className={styles.form}
          aria-label={form === 'take' ? 'Take over' : 'New round'}
          onSubmit={(event) => {
            event.preventDefault();
            if (form === 'take') take();
            else startRound();
          }}
        >
          {form === 'take' ? (
            <>
              <FormRow
                label={takeOver.label}
                hint={`Required. It goes to the history.${suffix}`}
                error={error === undefined || ended.length > 0 ? undefined : `${error}${suffix}`}
              >
                <TextArea
                  value={reason}
                  disabled={sending}
                  onChange={(text) => {
                    setReason(text);
                    setError(undefined);
                  }}
                />
              </FormRow>
              <p id={noteId} className={styles.note}>
                {takeOver.note}
              </p>
              <Hint id={endedId} title="Take over is off:" reasons={ended} />
              {buttons(
                <Button
                  type="submit"
                  variant="primary"
                  busy={sending}
                  disabled={
                    !sending &&
                    (reason.trim() === '' || unavailable !== undefined || ended.length > 0)
                  }
                  describedBy={ended.length > 0 ? endedId : noteId}
                >
                  {sending ? 'Taking over' : takeOver.go}
                </Button>,
              )}
            </>
          ) : (
            <>
              {error !== undefined && ended.length === 0 && (
                <Banner variant="error" icon="x" detail={error}>
                  {unanswered ? 'The round may have been started' : 'The round was not started'}
                </Banner>
              )}
              <p id={noteId} className={styles.note}>
                <NoteText parts={unanswered ? [AGAIN] : round.note} />
                {suffix}
              </p>
              <Hint id={endedId} title="New round is off:" reasons={ended} />
              {buttons(
                <Button
                  type="submit"
                  variant="primary"
                  busy={sending}
                  disabled={!sending && (unavailable !== undefined || ended.length > 0)}
                  describedBy={ended.length > 0 ? endedId : noteId}
                >
                  {sending ? 'Starting' : unanswered ? 'Send again' : round.go}
                </Button>,
              )}
            </>
          )}
        </form>
      )}
    </div>
  );
}
