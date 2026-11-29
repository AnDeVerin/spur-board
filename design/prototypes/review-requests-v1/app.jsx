// Review requests V1 prototype: a second flow of a project, a tab beside the usual one. A card is a colleague's pull
// request where a review is requested from the operator's GitHub account. An agent reviewer posts
// "request changes" or "approve"; the operator watches and can act.
// Columns by executor: Review (the agent), Yours (the operator), Author, Approved, Done.
// The board header, the column, the task view shell, the history and the inbox panel are
// simplified stand-ins for the app's own parts; the proposed parts carry a `proposed-*` class and
// a `data-proposed` attribute.
const { useState, useEffect, useRef, Fragment } = DS.React;

const params = new URLSearchParams(location.search);
const pick = (name, allowed) => {
  const value = params.get(name);
  return allowed.includes(value) ? value : allowed[0];
};
const state = pick('state', [
  'default',
  'empty',
  'busy',
  'source-blind',
  'task',
  'task-history',
  'task-running',
  'take-over',
  'new-round',
  'approve',
  'approve-stale',
  'hand-back',
  'cancelling',
  'cancelled-late',
  'approved-head-moved',
  'draft-after-round',
  'yours-changes-requested',
  'yours-approved',
  'waiting-long',
  'inbox',
  'done-reasons',
  'project-menu',
  'one-flow',
]);
const initialTheme = pick('theme', ['dark', 'light']);
const marks = pick('marks', ['on', 'off']);
/** `view=board` keeps the task view of a state closed; `view=task` opens it where the board is first. */
const view = params.get('view');
const BOARD_FIRST = ['draft-after-round', 'yours-changes-requested', 'yours-approved'];

/** The card whose task view a state opens, and the form open in it. */
const TASK_OF = {
  task: 412,
  'take-over': 412,
  'new-round': 412,
  approve: 412,
  'approve-stale': 412,
  'task-history': 412,
  'hand-back': 419,
  'draft-after-round': 431,
  'yours-changes-requested': 419,
  'yours-approved': 419,
  'task-running': 431,
  cancelling: 431,
  'cancelled-late': 431,
};
const FORM_OF = {
  'take-over': 'take-over',
  'new-round': 'new-round',
  approve: 'approve',
  'approve-stale': 'approve',
  'hand-back': 'new-round',
};

function applyTheme(preference) {
  const light =
    preference === 'light' ||
    (preference === 'auto' && matchMedia('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
}

const pad = (value) => String(value).padStart(2, '0');
function clock(iso) {
  const date = new Date(iso);
  return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}
function age(iso, now) {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const prHref = (repo, number) => `https://example.test/${repo}/pull/${number}`;

function Proposed() {
  return <span className="proposed-label">proposed</span>;
}

// ---- Columns: by executor (operator decision, 2026-11-29) ----------------------------------

const COLUMNS = [
  { id: 'review', label: 'Review', who: 'the agent reviews', icon: 'agent' },
  { id: 'yours', label: 'Yours', who: 'you review; the agent does not start', icon: 'person' },
  { id: 'author', label: 'Author', who: 'the author answers', icon: 'person' },
  { id: 'approved', label: 'Approved', who: 'waits for the merge', icon: 'merge' },
  { id: 'done', label: 'Done', who: 'closed, with the reason', icon: 'check' },
];

/**
 * `phase`: queued, running, author, approved or done. `owner`: agent, or operator once taken over.
 * A taken-over request follows the operator's reviews on GitHub: his "request changes" moves it to
 * Author, his approval to Approved, and a re-request brings it back to Yours.
 */
function columnOf(card) {
  if (['author', 'approved', 'done'].includes(card.phase)) return card.phase;
  return card.owner === 'operator' ? 'yours' : 'review';
}
const ourMove = (card) => card.phase === 'queued' || card.phase === 'running';
/**
 * A draft matters only where the move is ours: it stays in Review, last, and gets no round. Once
 * we requested changes, a draft is in Author like any other request and only carries the chip.
 */
const pausedDraft = (card) => Boolean(card.draft) && ourMove(card);
/** A paused draft does not wait for us. Approved requests are finished work. */
const waitsForUs = (card) => ourMove(card) && !card.draft;

// ---- Card -----------------------------------------------------------------------------------

/** Findings by priority, as the reviewer counts them: P1 and P2 block, P3 does not. */
const blocking = (findings) => (findings.P1 ?? 0) + (findings.P2 ?? 0);
const levels = (findings, keys, separator) =>
  keys
    .filter((key) => findings[key] > 0)
    .map((key) => `${findings[key]} ${key}`)
    .join(separator);
/** The findings line of a round: `2 blockers: 1 P1, 1 P2 · 3 P3`, or `no findings`. */
function findingText(findings) {
  const parts = [];
  if (blocking(findings) > 0)
    parts.push(`${plural(blocking(findings), 'blocker')}: ${levels(findings, ['P1', 'P2'], ', ')}`);
  if (findings.P3 > 0) parts.push(`${findings.P3} P3`);
  return parts.join(' · ') || 'no findings';
}
/** The compact form for a card: the blocking ones only; an approval may carry its P3 count. */
function verdictText({ kind, findings }) {
  if (kind === 'approved') return findings?.P3 > 0 ? `approved · ${findings.P3} P3` : 'approved';
  return findings
    ? `changes requested · ${levels(findings, ['P1', 'P2'], ' · ')}`
    : 'changes requested';
}

/**
 * What a card shows under its two lines. `live` is a dot and words for what runs now; chips are
 * facts. Only `warn` chips and the rail ask for attention; the rest stay quiet.
 */
function cardMarks(card, columnId, now, thresholdMin) {
  const waitedMin = (now - Date.parse(card.requestedAt)) / 60000;
  const waits =
    card.phase === 'queued' &&
    card.owner === 'agent' &&
    !card.draft &&
    card.round === 0 &&
    waitedMin > thresholdMin;
  const live = card.cancelling
    ? { tone: 'warn', hollow: true, text: 'cancelling the round…' }
    : card.phase === 'running'
      ? { tone: 'working', text: 'round running' }
      : null;
  const again = card.reRequested || card.afterApproval;
  const chips = [];
  const chip = (tone, text, title) => chips.push({ tone, text, title });
  if (card.owner === 'operator' && columnId !== 'yours' && card.phase !== 'done')
    chip('you', 'yours', 'You took this pull request over; the agent does not start');
  if (card.afterApproval)
    chip('warn', 'new commit after approval', 'Our approval is on an older commit; a new round');
  if (waits)
    chip('warn', `waits ${age(card.requestedAt, now)}`, `No round after ${thresholdMin} min`);
  if (card.draft) chip('ghost', 'draft', 'A draft gets no new round until it is ready');
  // `re-requested` and `new commit after approval` already say why the card is queued.
  else if (card.phase === 'queued' && card.owner === 'agent' && !waits && !again)
    chip('ghost', 'queued');
  if (card.reRequested) chip('default', 're-requested', 'The author asked for another round');
  if (card.verdict)
    chip(
      card.verdict.kind === 'approved' ? 'ready' : 'default',
      verdictText(card.verdict),
      card.verdict.by === 'operator' ? 'Your review on GitHub' : 'Our last verdict on GitHub',
    );
  if (card.headMoved)
    chip('ghost', 'head moved', 'New commits since our request for changes; no new round yet');
  const rail =
    waits || card.afterApproval || card.cancelling
      ? 'attention'
      : card.phase === 'running'
        ? 'working'
        : 'none';
  return { live, chips, rail, quiet: pausedDraft(card) ? 'no round until ready' : null };
}

const REASON_ICON = {
  merged: 'merge',
  closed: 'x',
  'request withdrawn': 'back',
  'skipped: trivial change': 'check',
  'merged before review': 'merge',
};

/** Proposed. A review request in an open column: two lines and the marks that apply. */
function RequestCard({ card, columnId, now, thresholdMin, first, onOpen }) {
  const open = (event) => {
    event.preventDefault();
    onOpen(card.number);
  };
  if (card.phase === 'done') {
    const loud = card.reason === 'merged before review';
    return (
      <a
        className={`proposed-request-card request-done ${DS.focusRing}`}
        data-proposed="request-card"
        href="#"
        title={card.title}
        onClick={open}
      >
        <span className="request-line">
          <span className="request-done-icon" data-loud={loud ? '' : undefined}>
            <DS.Icon name={REASON_ICON[card.reason]} />
          </span>
          <b className="request-number">#{card.number}</b>
          <span className="request-title">{card.title}</span>
          <span className="request-age">{age(card.enteredAt, now)}</span>
        </span>
        <span className="request-meta">
          {loud ? <DS.Chip tone="warn">{card.reason}</DS.Chip> : <span>{card.reason}</span>}
          <span className="request-meta-text">· {card.author}</span>
        </span>
      </a>
    );
  }
  const { live, chips, rail, quiet } = cardMarks(card, columnId, now, thresholdMin);
  return (
    <a
      className={`proposed-request-card ${DS.quiet} ${DS.focusRing}`}
      data-proposed="request-card"
      data-rail={rail}
      href="#"
      title={card.title}
      onClick={open}
    >
      <span className="request-line">
        <b className="request-number">#{card.number}</b>
        {card.title}
      </span>
      <span className="request-meta">
        <span className="request-meta-text">
          {card.author}
          {card.round > 0 && ` · round ${card.round}`} · {card.head}
        </span>
        <span className="request-age" title="Time in this column">
          {age(card.enteredAt, now)}
        </span>
      </span>
      {(live || chips.length > 0 || first) && (
        <span className="request-marks">
          {live && (
            <span className="request-live" data-tone={live.tone}>
              <DS.StatusDot tone={live.tone} hollow={Boolean(live.hollow)} />
              {live.text}
            </span>
          )}
          {chips.map((entry) => (
            <Fragment key={entry.text}>
              <DS.Chip tone={entry.tone} title={entry.title}>
                {entry.text}
              </DS.Chip>
              {entry.text === 'draft' && quiet && <span className="request-quiet">{quiet}</span>}
            </Fragment>
          ))}
          {first && <Proposed />}
        </span>
      )}
    </a>
  );
}

/** A stand-in for the app column: the name, the count and a quiet line on who acts. */
function Column({ column, cards, now, thresholdMin, first, frozen, onOpen }) {
  if (cards.length === 0)
    return (
      <section className={`spine ${DS.quiet}`} title={`${column.label}: empty`}>
        <span className="column-count">0</span>
        <h2 className="column-label spine-name">{column.label}</h2>
      </section>
    );
  const done = column.id === 'done';
  // Longest in the column first; paused drafts last in Review. Done: newest first.
  const sorted = [...cards].sort(
    (a, b) =>
      pausedDraft(a) - pausedDraft(b) ||
      (Date.parse(a.enteredAt) - Date.parse(b.enteredAt)) * (done ? -1 : 1),
  );
  return (
    <section className="column">
      <div className={`column-head ${DS.quiet}`}>
        <div className="column-name">
          <h2 className="column-label">{column.label}</h2>
          <span className="column-count">{cards.length}</span>
        </div>
        <div className="column-exec">
          <DS.Icon name={column.icon} />
          {column.who}
        </div>
      </div>
      <div
        className={done ? 'column-body column-done' : 'column-body'}
        data-frozen={frozen ? '' : undefined}
      >
        {sorted.map((card, index) => (
          <RequestCard
            key={card.number}
            card={card}
            columnId={column.id}
            now={now}
            thresholdMin={thresholdMin}
            first={first && index === 0}
            onOpen={onOpen}
          />
        ))}
      </div>
    </section>
  );
}

// ---- Task view ------------------------------------------------------------------------------

const BALL = {
  queued: 'the agent reviewer',
  running: 'the agent reviewer',
  author: 'the author',
  approved: 'the author: waiting for the merge',
  done: 'nobody',
};
const STATE_TEXT = {
  queued: 'queued for a round',
  running: 'a round is running',
  author: 'changes requested: waiting for the author',
  approved: 'approved: waiting for the merge',
};

function facts(card, operator) {
  const yours = card.owner === 'operator' && card.phase !== 'done';
  const stateText = card.cancelling
    ? 'taken over: cancelling the round'
    : card.phase === 'done'
      ? `closed: ${card.reason}`
      : pausedDraft(card) && !yours
        ? 'Draft: rounds paused'
        : !yours
          ? `${STATE_TEXT[card.phase]}${card.draft ? ' · draft' : ''}`
          : card.phase === 'author'
            ? 'you requested changes: waiting for the author'
            : card.phase === 'approved'
              ? 'you approved: waiting for the merge'
              : 'taken over: you review on GitHub';
  return [
    { key: 'State', value: stateText },
    { key: 'Round', value: card.round > 0 ? String(card.round) : 'none yet' },
    {
      key: 'Head',
      value: `${card.head}${card.headMoved ? ' · moved since our review' : ''}${card.afterApproval ? ' · newer than our approval' : ''}`,
    },
    {
      key: 'Last verdict',
      value: card.verdict
        ? `${verdictText(card.verdict)}${card.verdict.by === 'operator' ? ' · your review' : ''}`
        : 'none yet',
    },
    {
      key: 'Ball',
      value:
        card.draft && !yours
          ? `the author, ${card.author}: not ready for review`
          : card.phase === 'author'
            ? `the author, ${card.author}`
            : yours && card.phase !== 'approved'
              ? `you (${operator})`
              : BALL[card.phase],
    },
    {
      key: 'Requested',
      value: `${clock(card.requestedAt)}${card.reRequested ? ' · re-requested since' : ''}`,
    },
  ];
}

/**
 * Proposed. The rounds of a request, newest first. An agent round has its findings: the agent
 * writes to GitHub and to the board. A review of the operator's own is "Your review": the board
 * reads it from GitHub, so it has the verdict, the head and the time, and no findings.
 */
function Rounds({ rounds }) {
  if (rounds.length === 0) return <p className="task-none">No round has started.</p>;
  return (
    <ol className="proposed-rounds" data-proposed="rounds" reversed>
      {[...rounds].reverse().map((round, index) => (
        <li key={index} className={`proposed-round ${DS.quiet}`}>
          <span className="round-main">
            <b>{round.by === 'operator' ? 'Your review' : `Round ${round.n}`}</b>
            <code className="task-sha">{round.head}</code>
            {round.verdict === 'running' ? (
              <span className="request-live" data-tone="working">
                <DS.StatusDot tone="working" />
                running
              </span>
            ) : (
              <DS.Chip tone={round.verdict === 'approved' ? 'ready' : 'default'}>
                {round.verdict === 'approved' ? 'approved' : 'changes requested'}
              </DS.Chip>
            )}
            {round.findings && (
              <span className="round-findings">{findingText(round.findings)}</span>
            )}
            {index === 0 && <Proposed />}
            {round.review && (
              <a className={`round-link ${DS.focusRing}`} href={round.review}>
                Review on GitHub
              </a>
            )}
          </span>
          {/* Optional: one line from the reviewer, only when it had something to say. */}
          {round.note && <span className="round-note">{round.note}</span>}
          <span className="round-sub">
            {round.by === 'operator'
              ? `${clock(round.at)} · read from GitHub`
              : `${clock(round.startedAt)} – ${round.endedAt ? clock(round.endedAt) : '…'} · started by ${round.startedBy}`}
          </span>
        </li>
      ))}
    </ol>
  );
}

function History({ events }) {
  if (!events) return <p className="task-none">No events in this prototype.</p>;
  return (
    <table className="history" aria-label="Request history">
      <tbody>
        {[...events].reverse().map((event, index) => (
          <tr key={index} className={DS.quiet}>
            <td className="history-when">{clock(event.at)}</td>
            <td className="history-what">
              {event.summary} · <span className="history-actor">{event.actor}</span>
            </td>
            <td className="history-kind">{event.kind}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Proposed. The operator's actions and the form of the chosen one. Take over and New round stay
 * on the board; Approve posts to GitHub and sits apart, in the attention colour. On a taken-over request New round hands it back to the agent.
 */
function Actions({ card, operator, initialForm }) {
  const [form, setForm] = useState(initialForm);
  const [reason, setReason] = useState('');
  const done = card.phase === 'done';
  const running = card.phase === 'running';
  const yours = card.owner === 'operator';
  const cancelling = Boolean(card.cancelling);
  const off = done || cancelling;
  const hint = done
    ? `Closed: ${card.reason}. Nothing to do here.`
    : cancelling
      ? 'Wait until the round is cancelled.'
      : card.draft && !yours
        ? 'Draft: rounds paused. New round opens when the pull request is ready for review.'
        : running
          ? 'A round is running: New round and Approve open when it ends. Take over stops it.'
          : null;
  const sha = <code className="task-sha">{card.head}</code>;
  const FORMS = {
    'take-over': {
      reason: `Take over #${card.number}: reason`,
      note: `${running ? 'The running round is cancelled. ' : ''}The agent starts no more rounds on this pull request: the review is yours. Nothing is posted to GitHub.`,
      go: 'Take over',
    },
    'new-round': {
      note: yours ? (
        <Fragment>
          Hands this pull request back to the agent and starts a round on {sha}. The reviewer posts
          its verdict to GitHub as <b>{operator}</b>.
        </Fragment>
      ) : (
        <Fragment>
          Starts round {card.round + 1} on head {sha} now, without a re-request. The reviewer posts
          its verdict to GitHub as <b>{operator}</b>.
        </Fragment>
      ),
      go: yours ? `Hand back and start round ${card.round + 1}` : `Start round ${card.round + 1}`,
    },
    approve: {
      outside: true,
      note: (
        <Fragment>
          Approves head {sha}. This posts an approval to GitHub as <b>{operator}</b>.
        </Fragment>
      ),
      go: `Approve ${card.head} on GitHub`,
    },
  };
  const spec = form && FORMS[form];
  const button = (id, label, disabled) => (
    <DS.Button
      disabled={disabled}
      expanded={form === id}
      onClick={() => {
        setForm(form === id ? null : id);
        setReason('');
      }}
    >
      {label}
    </DS.Button>
  );
  return (
    <div className="proposed-request-actions" data-proposed="request-actions">
      <div className="actions-row">
        <span className="actions-group">
          <span className="actions-label">On the board</span>
          <span className="actions-buttons">
            {button('take-over', yours && !done ? 'Yours' : 'Take over…', off || yours)}
            {button('new-round', 'New round…', off || running || (card.draft && !yours))}
          </span>
        </span>
        <span className="actions-group" data-outside="">
          <span className="actions-label">Posts to GitHub as {operator}</span>
          {button('approve', 'Approve…', off || running)}
        </span>
        <Proposed />
      </div>
      {hint && <p className="actions-hint">{hint}</p>}
      {spec && (
        <div className="actions-form" data-outside={spec.outside ? '' : undefined}>
          {form === 'approve' && card.formHead && (
            <DS.Banner
              variant="error"
              icon="x"
              detail={`This form opened on ${card.formHead}; the head is now ${card.head}. Nothing was posted. Look at the new commits, then approve again.`}
            >
              Not approved: the head moved
            </DS.Banner>
          )}
          {spec.reason && (
            <DS.FormRow label={spec.reason} hint="Required. It goes to the history.">
              <DS.TextArea value={reason} onChange={setReason} label="Reason" />
            </DS.FormRow>
          )}
          <p className="actions-note" id="actions-note">
            {spec.note}
          </p>
          <div className="actions-buttons">
            <DS.Button
              variant="primary"
              disabled={Boolean(spec.reason) && reason.trim() === ''}
              describedBy="actions-note"
              onClick={() => setForm(null)}
            >
              {spec.go}
            </DS.Button>
            <DS.Button onClick={() => setForm(null)}>Cancel</DS.Button>
          </div>
        </div>
      )}
    </div>
  );
}

const TASK_TABS = [
  { value: 'overview', label: 'Overview' },
  { value: 'history', label: 'History' },
];

/**
 * A stand-in for the app's task view, with the proposed actions and rounds in it. The tabs sit
 * at the right of the header, before Close, as in the app's task panel.
 */
function TaskView({ card, fixture, column, now, onClose }) {
  const { operator, repo } = fixture;
  const late = card.lateVerdict;
  const [tab, setTab] = useState(state === 'task-history' ? 'history' : 'overview');
  return (
    <DS.Modal
      open
      onClose={onClose}
      title={`#${card.number}`}
      detail={
        <Fragment>
          {' · '}
          <span className="task-column">{column.label.toUpperCase()}</span>
          {' · '}
          {age(card.enteredAt, now)}
        </Fragment>
      }
      actions={
        <DS.Tabs id="task-tabs" label="Task view" tabs={TASK_TABS} value={tab} onChange={setTab} />
      }
    >
      <DS.TabPanel tabsId="task-tabs" value={tab}>
        {tab === 'history' ? (
          <History events={card.history} />
        ) : (
          <Fragment>
            <div className="task-top">
              <h2 className="task-title">{card.title}</h2>
              <div className="task-links">
                <span className="task-author">
                  <DS.Icon name="person" />
                  {card.author}
                </span>
                <DS.Chip
                  href={prHref(repo, card.number)}
                  label={`Open on GitHub, ${repo} #${card.number}`}
                >
                  <DS.Icon name="pr" />
                  Open on GitHub
                </DS.Chip>
              </div>
              {card.cancelling && (
                <DS.Banner
                  variant="info"
                  icon="clock"
                  detail={`You took over at ${clock(card.takenOverAt)}. Waiting for the reviewer to confirm the stop; until then its verdict can still go out, and no action is open.`}
                >
                  Cancelling the round…
                </DS.Banner>
              )}
              {late && (
                <DS.Banner
                  variant="warning"
                  icon="pulse"
                  detail={
                    <Fragment>
                      Round {late.round} posted "changes requested" to GitHub as {operator} at{' '}
                      {clock(late.at)}, before the stop reached the reviewer. The pull request is
                      still yours.{' '}
                      <a className={`round-link ${DS.focusRing}`} href={late.review}>
                        Review on GitHub
                      </a>
                    </Fragment>
                  }
                >
                  The verdict went out before the stop
                </DS.Banner>
              )}
              <Actions
                card={card}
                operator={operator}
                initialForm={card.number === TASK_OF[state] ? (FORM_OF[state] ?? null) : null}
              />
            </div>
            <DS.CollapsibleSection title="Facts">
              <DS.KeyValueBox rows={facts(card, operator)} />
            </DS.CollapsibleSection>
            <DS.CollapsibleSection title="Rounds" count={(card.rounds ?? []).length}>
              <Rounds rounds={card.rounds ?? []} />
            </DS.CollapsibleSection>
          </Fragment>
        )}
      </DS.TabPanel>
    </DS.Modal>
  );
}

// ---- Inbox ----------------------------------------------------------------------------------

/** A stand-in for the app's inbox panel; every item here is of a proposed kind. */
function InboxPanel({ items, now, onOpen, onClose }) {
  return (
    <DS.SidePanel open onClose={onClose} icon="inbox" title="Inbox" detail={` · ${items.length}`}>
      <ul className="panel-list">
        {items.map((item) => (
          <li
            key={item.id}
            className={`panel-item proposed-inbox-item ${DS.quiet}`}
            data-proposed="inbox-item"
            data-kind={item.kind}
          >
            <Proposed />
            <span className="panel-item-head">
              <DS.StatusDot tone="warn" />
              <b>{item.title}</b>
              <span className="panel-item-age">{age(item.at, now)}</span>
            </span>
            <span className="panel-item-text">{item.text}</span>
            <span className="panel-item-text">{item.action}</span>
            <button
              type="button"
              className={`panel-item-open ${DS.focusRing}`}
              onClick={() => onOpen(item.number)}
            >
              Open #{item.number}
            </button>
          </li>
        ))}
      </ul>
    </DS.SidePanel>
  );
}

// ---- Shell ----------------------------------------------------------------------------------

/** Forty cards for `?state=busy`, made from the fixture's titles: enough to judge the density. */
const BUSY_MIX = { queued: 5, running: 3, yours: 3, author: 12, approved: 6, done: 11 };
function busyCards(fixture, now) {
  const cards = [];
  let i = 0;
  for (const [kind, count] of Object.entries(BUSY_MIX)) {
    for (let k = 0; k < count; k += 1, i += 1) {
      const phase = kind === 'yours' ? 'queued' : kind;
      const again = kind === 'queued' && k % 2 === 1;
      const changes = {
        kind: 'changes_requested',
        findings: { P1: k % 3 === 0 ? 1 : 0, P2: 1 + (k % 2) },
      };
      // Queued requests stay under the wait threshold: the busy board is a calm one.
      const minutes = kind === 'queued' ? 3 + k * 5 : 4 + ((i * 37) % 290);
      const at = new Date(now - minutes * 60000).toISOString();
      cards.push({
        number: 560 - i * 3 - (i % 2),
        title: fixture.busyTitles[i % fixture.busyTitles.length],
        author: ['mira-k', 'tomasz-b'][i % 2],
        phase,
        owner: kind === 'yours' ? 'operator' : 'agent',
        round: kind === 'queued' ? (again ? 1 : 0) : 1 + (i % 3),
        head: (0x1a2b3c4 + i * 0x9e377).toString(16).padStart(7, '0').slice(-7),
        requestedAt: at,
        enteredAt: at,
        reRequested: again,
        headMoved: phase === 'author' && k % 4 === 3,
        verdict:
          phase === 'approved'
            ? { kind: 'approved' }
            : phase === 'author' || kind === 'yours' || again
              ? changes
              : undefined,
        reason: phase === 'done' ? fixture.busyReasons[k % fixture.busyReasons.length] : undefined,
      });
    }
  }
  return cards;
}

function cardsFor(fixture, now) {
  if (state === 'empty') return [];
  if (state === 'busy') return busyCards(fixture, now);
  // The inbox lists the long wait, so its board shows the same card.
  const { patch = {}, add = [] } = fixture.states[state === 'inbox' ? 'waiting-long' : state] ?? {};
  return [...fixture.requests.map((card) => ({ ...card, ...patch[card.number] })), ...add];
}

const FLOW_LABEL = { dev: 'Dev', reviews: 'Reviews' };

/**
 * A stand-in for the app's project switcher (`board/Header.tsx`): a button that opens a plain
 * list. Here each project names its flows, quietly.
 */
function Switcher({ projects, projectId, onChoose }) {
  const [open, setOpen] = useState(state === 'project-menu');
  const wrapper = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const outside = (event) => !wrapper.current.contains(event.target) && setOpen(false);
    const key = (event) => event.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', key);
    };
  }, [open]);
  return (
    <div className="switcher" ref={wrapper}>
      <DS.Button expanded={open} controls="project-list" onClick={() => setOpen(!open)}>
        <span className="switcher-label">
          <span className="switcher-id">{projectId}</span>
          <DS.Icon name="caret" />
        </span>
      </DS.Button>
      <ul id="project-list" className="switcher-list" hidden={!open} aria-label="Projects">
        {projects.map((project) => (
          <li key={project.id} className="switcher-item">
            <DS.Button
              onClick={() => {
                onChoose(project.id);
                setOpen(false);
              }}
            >
              <span className="switcher-label">
                <span className="switcher-id">{project.id}</span>
                <span className="switcher-flows">
                  · {project.flows.map((flow) => FLOW_LABEL[flow]).join(', ')}
                </span>
                {project.id === projectId && <DS.Icon name="check" label="current" />}
              </span>
            </DS.Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Board({ fixture, now }) {
  const [projectId, setProjectId] = useState(state === 'one-flow' ? 'orbit-api' : 'acme-web');
  const [flow, setFlow] = useState('reviews');
  const project = fixture.projects.find((entry) => entry.id === projectId);
  const [opened, setOpened] = useState(
    view === 'board' || (BOARD_FIRST.includes(state) && view !== 'task')
      ? null
      : (TASK_OF[state] ?? null),
  );
  const [panel, setPanel] = useState(state === 'inbox' || state === 'waiting-long');
  const cards = cardsFor(fixture, now);
  const columns = COLUMNS;
  const blind = state === 'source-blind';
  const inbox = fixture.inbox.filter(
    (item) => state !== 'waiting-long' || item.kind === 'request_waiting',
  );
  const openedCard = cards.find((card) => card.number === opened);
  const firstColumn = columns.find((column) =>
    cards.some((card) => card.phase !== 'done' && columnOf(card) === column.id),
  );
  const reviews = project.flows.includes('reviews') && flow === 'reviews';
  const waiting = cards.filter(waitsForUs).length;
  return (
    <Fragment>
      <div className="board-top">
        <DS.Logo />
        <Switcher projects={fixture.projects} projectId={projectId} onChoose={setProjectId} />
        {/* Proposed: a project with more than one flow shows its flows as tabs; one flow, none. */}
        {project.flows.length > 1 && (
          <span className="proposed-flow-tabs" data-proposed="flow-tabs">
            <DS.Tabs
              id="flow"
              label="Flow"
              tabs={project.flows.map((entry) => ({
                value: entry,
                label: FLOW_LABEL[entry],
                // The Reviews tab says how many requests wait for us, also from the Dev tab.
                count: entry === 'reviews' ? waiting : undefined,
              }))}
              value={flow}
              onChange={setFlow}
            />
            <Proposed />
          </span>
        )}
        <span className="board-tools">
          <DS.IconButton icon="inbox" label="Inbox" onClick={() => setPanel(true)} />
        </span>
      </div>
      {reviews && (
        <p className="proposed-summary" data-proposed="summary" role="status">
          <span>
            <b>{waiting}</b> wait for us ·{' '}
            <b>{cards.filter((card) => card.phase === 'author').length}</b> wait for the author
          </span>
          <Proposed />
        </p>
      )}
      {reviews && blind && (
        <DS.Banner
          variant="warning"
          icon="pulse"
          detail={`${fixture.source.error}. Cards show what was known then; no round starts until the source is read again.`}
        >
          Review requests cannot be read since {clock(fixture.source.failingSince)}
        </DS.Banner>
      )}
      <main className="board-main">
        {!reviews ? (
          <p className="board-empty">
            <b>
              {projectId} · {FLOW_LABEL.dev}
            </b>
            {project.flows.length > 1
              ? 'The usual flow: a card is our pull request on its way to the merge. See the prototype board-v1-2.'
              : 'This project has one flow, the usual one, so it shows no flow tabs. See the prototype board-v1-2.'}
          </p>
        ) : cards.length === 0 ? (
          <p className="board-empty" role="status">
            <b>Nobody is waiting for your review</b>
            Review requests for {fixture.operator} in {fixture.repo} appear here.
          </p>
        ) : (
          columns.map((column) => (
            <Column
              key={column.id}
              column={column}
              cards={cards.filter((card) => columnOf(card) === column.id)}
              now={now}
              thresholdMin={fixture.waitThresholdMin}
              first={column === firstColumn}
              frozen={blind}
              onOpen={setOpened}
            />
          ))
        )}
      </main>
      {reviews && openedCard && (
        <TaskView
          key={opened}
          card={openedCard}
          fixture={fixture}
          column={columns.find((column) => column.id === columnOf(openedCard))}
          now={now}
          onClose={() => setOpened(null)}
        />
      )}
      {panel && (
        <InboxPanel
          items={inbox}
          now={now}
          onOpen={(number) => {
            setPanel(false);
            setOpened(number);
          }}
          onClose={() => setPanel(false)}
        />
      )}
    </Fragment>
  );
}

function App({ fixture }) {
  const [preference, setPreference] = useState(initialTheme);
  document.documentElement.dataset.marks = marks;
  return (
    <div className="shell">
      <Board fixture={fixture} now={Date.parse(fixture.now)} />
      <footer className="proto-bar">
        <span className="proto-bar-note">review-requests-v1 · {state}</span>
        <DS.ThemeSwitch
          value={preference}
          onChange={(value) => {
            setPreference(value);
            applyTheme(value);
          }}
        />
      </footer>
    </div>
  );
}

applyTheme(initialTheme);
fetch('fixture.json')
  .then((response) => response.json())
  .then((fixture) => {
    DS.ReactDOM.createRoot(document.getElementById('root')).render(<App fixture={fixture} />);
  });
