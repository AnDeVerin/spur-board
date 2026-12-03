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
  sentences,
  takeOverForm,
  type TextPart,
} from './review-task-model.ts';
import styles from './ReviewActions.module.css';

type Form = 'take' | 'round';
type Intent = ReturnType<BoardData['takeOverIntent']>;
type RoundAnswer = Parameters<Parameters<BoardData['newRoundIntent']>[1]>[0];

const MAX = 20_000;
const TOO_LONG = 'Reason must be 20,000 characters or fewer.';
const TAKEN = 'Taken over.';
const FAILED = 'The request failed. Send again to retry.';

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
  const [done, setDone] = useState('');
  // One intent per form and reason text, so a retry of the same text keeps its key.
  const intent = useRef<{ text: string; value: Intent } | undefined>(undefined);
  // The answer to New round. A ref, not a variable of one send: a retry reuses the first intent.
  const started = useRef<RoundAnswer | undefined>(undefined);
  // The button that holds focus; one that turns off loses focus without a blur event of its own.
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
  }, [off.take, off.round]);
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
    setDone('');
    setForm(name);
  };
  const send = (create: () => Intent, text: string, success: () => string) => {
    if (sending || unavailable !== undefined) return;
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
      () => takeOverIntent(value.task.key, reason),
      reason,
      () => TAKEN,
    );
  };
  const round = newRoundForm(value, row);
  const startRound = () => {
    const { number } = round;
    send(
      () =>
        newRoundIntent(value.task.key, (answer) => {
          started.current = answer;
        }),
      '',
      () => {
        const answer = started.current;
        // Past tense: the line stays while the live facts above and below it move on.
        if (answer?.queued === true) return `Round ${String(number)} was queued.`;
        // An answer that names a known untaken turn is that round, not one more.
        const same = value.rounds?.find((entry) => entry.turn === answer?.turn);
        return same === undefined
          ? `Round ${String(number)} was requested.`
          : `Round ${String(same.number)} was already requested.`;
      },
    );
  };

  const action = (name: Form, label: string) => (
    <span
      data-action={name}
      onFocus={(event) => {
        if (event.target instanceof HTMLButtonElement) held.current = event.target;
      }}
      onBlur={() => {
        if (held.current?.disabled !== true) held.current = null;
      }}
    >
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
    >
      <Hint id={`${id}-round`} title="New round is off:" reasons={hints.round} />
      <Hint id={`${id}-take`} title="Take over is off:" reasons={hints.take} />
      <div>
        <div className={styles.buttons}>
          {action('take', hints.yours ? 'Yours' : 'Take over…')}
          {action('round', 'New round…')}
        </div>
        <p role="status" className={styles.status}>
          {done === TAKEN ? sentences(done, heldInDone(row)) : done}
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
                error={error === undefined ? undefined : `${error}${suffix}`}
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
              {buttons(
                <Button
                  type="submit"
                  variant="primary"
                  busy={sending}
                  disabled={!sending && (reason.trim() === '' || unavailable !== undefined)}
                  describedBy={noteId}
                >
                  {sending ? 'Taking over' : takeOver.go}
                </Button>,
              )}
            </>
          ) : (
            <>
              {error !== undefined && (
                <Banner variant="error" icon="x" detail={error}>
                  The round was not started
                </Banner>
              )}
              <p id={noteId} className={styles.note}>
                <NoteText parts={round.note} />
                {suffix}
              </p>
              {buttons(
                <Button
                  type="submit"
                  variant="primary"
                  busy={sending}
                  disabled={!sending && unavailable !== undefined}
                  describedBy={noteId}
                >
                  {sending ? 'Starting' : round.go}
                </Button>,
              )}
            </>
          )}
        </form>
      )}
    </div>
  );
}
