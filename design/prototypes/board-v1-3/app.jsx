// Board V1.3 prototype: the submit line a card shows in the turn line's place while a submit waits
// to be confirmed. The column and the card are simplified stand-ins for the app's own; only the
// submit line is proposed. `pnpm ds:build` compiles this file into the kit.
const { useState } = DS.React;

const STATES = ['no-pr', 'pr-linked', 'overdue'];
const params = new URLSearchParams(location.search);
const state = STATES.includes(params.get('state')) ? params.get('state') : STATES[0];
const initialTheme = params.get('theme') === 'light' ? 'light' : 'dark';

function applyTheme(preference) {
  const light =
    preference === 'light' ||
    (preference === 'auto' && matchMedia('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
}

/** `Nm` under an hour, `Hh Mm` after, as the card's ages read. */
function age(fromIso, now) {
  const minutes = Math.max(0, Math.round((now - Date.parse(fromIso)) / 60000));
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60 === 0 ? '' : ` ${minutes % 60}m`}`;
}

/** `14:40 15/11/26`, the board's UTC date format. */
function dataTime(iso) {
  const date = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} ${pad(date.getUTCDate())}/${pad(
    date.getUTCMonth() + 1,
  )}/${pad(date.getUTCFullYear() % 100)}`;
}

// Proposed: the submit line. Confirming draws a hollow unknown dot; past the confirmation window
// a hollow warn dot, the attention rail and age, and other words.
function ProposedSubmitLine({ submission, now }) {
  const overdue = now > Date.parse(submission.pendingUntil);
  const label = `Submit ${submission.sha} pending confirmation, submitted ${dataTime(
    submission.at,
  )}${overdue ? `; the confirmation window passed at ${dataTime(submission.pendingUntil)}` : ''}`;
  // The label sits above the line, outside its flex row, so the line's text never shrinks for it.
  return (
    <DS.React.Fragment>
      <span className="proposed-label">proposed</span>
      <div className="card-turn proposed-submit-line" data-proposed="submit-line" title={label}>
        <DS.StatusDot tone={overdue ? 'warn' : 'unknown'} hollow />
        <span className="card-who">
          submit <b>{submission.sha.slice(0, 7)}</b>
        </span>{' '}
        <span className="card-age" data-kind={overdue ? 'overdue' : 'submit'}>
          {overdue ? 'not confirmed' : 'confirming'} · {age(submission.at, now)}
        </span>
      </div>
    </DS.React.Fragment>
  );
}

/** The stand-in card: key, age in the column, title, PR cells or `no PR yet`, the line. */
function Card({ row, now }) {
  const overdue = now > Date.parse(row.submission.pendingUntil);
  const pr = row.prSummary;
  return (
    <div className={`card-wrap ${DS.quiet}`} data-turn={overdue ? 'overdue' : 'submit'}>
      <a className={`card ${DS.focusRing}`} href={`?state=${state}`}>
        <span className="card-key-row">
          <b className="card-key">#{row.key.split('#')[1]}</b>
          <span className="card-entered" title="Time in this column">
            {age(row.columnEnteredAt, now)}
          </span>
        </span>
        <span className="card-title">{row.title}</span>
        {pr ? (
          <span className="card-cells">
            <span className="card-cell" data-tone="pend">
              <DS.Icon name="clock" />
              {pr.checks.pass}/{pr.checks.total}
            </span>
            <span className="card-cell" data-tone="ok">
              <DS.Icon name="merge" />
            </span>
            <span className="card-cell" data-tone="ok">
              <DS.Icon name="bubble" />
              {pr.threads.resolved}/{pr.threads.total}
            </span>
            <span className="card-cell">
              <DS.Icon name="person" />–
            </span>
          </span>
        ) : (
          <span className="card-placeholder">no PR yet</span>
        )}
        <ProposedSubmitLine submission={row.submission} now={now} />
      </a>
    </div>
  );
}

function Board({ fixture }) {
  const [preference, setPreference] = useState(initialTheme);
  const now = Date.parse(fixture.now);
  return (
    <main className="board">
      <section className="column" aria-label={`${fixture.title} column`}>
        <h1 className="column-head">{fixture.title}</h1>
        <Card row={fixture.rows[state]} now={now} />
      </section>
      {/* The theme menu opens upward, so the switch sits in a bottom bar, as in the app. */}
      <footer className="board-footer">
        <DS.ThemeSwitch
          value={preference}
          onChange={(value) => {
            setPreference(value);
            applyTheme(value);
          }}
        />
      </footer>
    </main>
  );
}

applyTheme(initialTheme);
fetch('fixture.json')
  .then((response) => response.json())
  .then((fixture) => {
    DS.ReactDOM.createRoot(document.getElementById('root')).render(<Board fixture={fixture} />);
  });
