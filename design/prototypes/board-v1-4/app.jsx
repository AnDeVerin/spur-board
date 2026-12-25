// Board V1.4 prototype: a session provider always has its status bar button and services box, as
// spur does. The bar and the services panel are stand-ins of the app's StatusBar.tsx and
// ServicesPanel.tsx built from kit exports; nothing here is proposed. `pnpm ds:build` compiles
// this file into the kit.
const { useEffect, useRef, useState } = DS.React;

const params = new URLSearchParams(location.search);
const pick = (name, allowed) => {
  const value = params.get(name);
  return allowed.includes(value) ? value : allowed[0];
};
const state = pick('state', ['healthy', 'blind', 'daemon-down', 'two', 'none']);
const initialTheme = pick('theme', ['dark', 'light']);
const initialOpen = params.get('open') === 'services';

const THEMES = [
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
  { value: 'auto', label: 'Auto', icon: 'auto' },
];
const THEME_ICONS = { light: 'sun', dark: 'moon', auto: 'auto' };
const ICONS = { daemon: 'pulse', slack: 'hash', github: 'pr', spur: 'mark', jira: 'diamond' };
const UNKNOWN = { tone: 'unknown', word: 'unknown' };
const POLLING = { tone: 'ok', word: 'polling' };
const GONE = [{ key: 'Unknown while the daemon does not answer.' }];
// Fractions of the limit, as the app's HOST_USAGE_LEVELS: Meter compares value / limit.
const USAGE = { warn: 0.8, error: 0.9, worse: 'high' };

function applyTheme(preference) {
  const light =
    preference === 'light' ||
    (preference === 'auto' && matchMedia('(prefers-color-scheme: light)').matches);
  document.documentElement.dataset.theme = light ? 'light' : 'dark';
}

const rows = (pairs) => pairs.map(([key, value]) => ({ key, value }));
const meter = (key, value, text) => ({
  key,
  value: (
    <>
      <DS.Meter name={key} value={value} limit={100} thresholds={USAGE} />
      {text && <span>{text}</span>}
    </>
  ),
});

/** The bar buttons and panel boxes of the chosen state, in the app's order. */
function model(fixture) {
  const down = state === 'daemon-down';
  const providers =
    state === 'none' ? [] : state === 'two' ? fixture.providers : fixture.providers.slice(0, 1);
  const providerHealth = (index) =>
    down
      ? UNKNOWN
      : state === 'blind' && index === 0
        ? { tone: 'error', word: fixture.blind.word }
        : POLLING;
  const providerRows = (provider, index) => {
    if (down) return GONE;
    if (state === 'blind' && index === 0)
      return rows([
        ['Last complete poll', fixture.blind.complete],
        ['Last observation', fixture.blind.observed],
        ['Blind', fixture.blind.reason],
        ['Freshness', 'fresh'],
        ['Warming up', 'no'],
        ['Budget', '—'],
      ]);
    return rows([
      ['Last complete poll', provider.complete],
      ['Last observation', provider.observed],
      ...fixture.source.slice(2),
    ]);
  };
  const service = (name, word) => ({
    service: name,
    icon: ICONS[name],
    name,
    ...(down
      ? name === 'daemon'
        ? { tone: 'error', word: `no answer since ${fixture.lastGood}` }
        : UNKNOWN
      : { tone: 'ok', word }),
  });
  const daemon = service('daemon', 'running');
  const slack = service('slack', 'up');
  const github = service('github', 'polling');
  const spur = service('spur', 'polling');
  const jira = service('jira', 'polling');
  const terms = providers.map((provider, index) => ({
    service: `sessions:${provider.name}`,
    icon: 'term',
    name: provider.name,
    ...providerHealth(index),
    rows: providerRows(provider, index),
  }));
  const hot = state === 'two';
  const host = fixture.host;
  const shared = [
    { ...daemon, rows: down ? [] : rows(fixture.daemon) },
    {
      service: 'host',
      icon: 'pulse',
      name: 'host',
      tone: null,
      rows: down
        ? GONE
        : [
            meter('CPU', host.cpu),
            meter('RAM', host.ram),
            meter('Disk', hot ? host.hotDisk : host.disk, hot ? host.hotFree : host.free),
          ],
    },
    { ...slack, rows: down ? GONE : rows(fixture.slack) },
    { ...spur, rows: down ? GONE : rows(fixture.source) },
    ...terms,
  ];
  const project = fixture.project.boxes.map((box) => {
    const health = box.owner === 'github' ? github : jira;
    const extra = box.points ? [['Points last hour', box.points]] : [];
    return {
      service: box.source,
      owner: box.owner,
      icon: box.icon,
      name: box.name,
      tone: health.tone,
      word: health.word,
      rows: down ? GONE : rows([...fixture.source.slice(0, 4), ...extra, ['Budget', '—']]),
    };
  });
  // Each button scrolls to its own box: a shared one by its name, github and jira to their
  // project box, as the app's scrollTarget picks a box of the button's service.
  const target = (item) => project.find((box) => box.owner === item.service)?.service;
  const bar = [daemon, slack, github, spur, ...terms, jira].map((item) => ({
    ...item,
    box: target(item) ?? item.service,
  }));
  return {
    bar,
    shared,
    project,
    alert: hot ? { tone: 'error', text: host.alert } : null,
  };
}

function Box({ box }) {
  const title = (
    <>
      <DS.Icon name={box.icon} />
      {box.name}
      {box.tone && (
        <span className="box-state" data-tone={box.tone}>
          <DS.StatusDot tone={box.tone} hollow={box.tone === 'unknown'} />
          {box.word}
        </span>
      )}
    </>
  );
  return (
    <section className={DS.quiet} data-box={box.service}>
      <DS.KeyValueBox title={title} rows={box.rows} />
    </section>
  );
}

function Board({ fixture }) {
  const [preference, setPreference] = useState(initialTheme);
  const [open, setOpen] = useState(initialOpen);
  const [scroll, setScroll] = useState(null);
  const footer = useRef(null);
  const list = useRef(null);
  const { bar, shared, project, alert } = model(fixture);
  const provider = bar.some((item) => item.service.startsWith('sessions:'));
  useEffect(() => {
    if (!open || scroll === null) return;
    list.current?.querySelector(`[data-box="${scroll.box}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [open, scroll]);
  const trigger = alert === null ? 'services' : `services: ${alert.text}`;
  return (
    <div className="screen">
      <main className="board-stand-in">
        <p>Board columns stand-in. State: {state}.</p>
      </main>
      <footer ref={footer} className={`${DS.quiet} bar`} aria-label="Board status">
        <button
          className={`${DS.focusRing} bar-trigger`}
          type="button"
          aria-label={trigger}
          title={alert === null ? undefined : trigger}
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
          }}
        >
          <DS.Icon name="pulse" />
          <span className="bar-label">services</span>
          {alert && <DS.StatusDot tone={alert.tone} />}
        </button>
        {bar.map((item) => {
          const label = `${item.name}: ${item.word}`;
          return (
            <button
              key={item.service}
              className={`${DS.focusRing} bar-service`}
              type="button"
              aria-label={label}
              title={label}
              onClick={() => {
                setOpen(true);
                setScroll((last) => ({ box: item.box, seq: (last?.seq ?? 0) + 1 }));
              }}
            >
              <DS.Icon name={item.icon} />
              <DS.StatusDot tone={item.tone} hollow={item.tone === 'unknown'} />
            </button>
          );
        })}
        <span className="bar-spacer" />
        <DS.HoverMenu
          label="Theme"
          icon={THEME_ICONS[preference]}
          items={THEMES}
          value={preference}
          onSelect={(value) => {
            setPreference(value);
            applyTheme(value);
          }}
        />
        <span className={provider ? 'bar-version with-provider' : 'bar-version'}>
          board {fixture.version}
        </span>
      </footer>
      <DS.SidePanel
        open={open}
        onClose={() => {
          setOpen(false);
        }}
        side="left"
        icon="pulse"
        title="Services"
        keepLive={footer}
      >
        <div ref={list} className="panel-list">
          {shared.map((box) => (
            <Box key={box.service} box={box} />
          ))}
          <section className="panel-group" aria-label={fixture.project.id}>
            <h2 className="panel-heading">{fixture.project.id}</h2>
            <div className="panel-boxes">
              {project.map((box) => (
                <Box key={box.service} box={box} />
              ))}
            </div>
          </section>
        </div>
      </DS.SidePanel>
    </div>
  );
}

applyTheme(initialTheme);
fetch('fixture.json')
  .then((response) => response.json())
  .then((fixture) => {
    DS.ReactDOM.createRoot(document.getElementById('root')).render(<Board fixture={fixture} />);
  });
