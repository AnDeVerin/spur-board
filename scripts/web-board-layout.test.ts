import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('draws the card accent with its dedicated rail token, preserving hairline offsets', () => {
  const css = readFileSync(
    new URL('../packages/web/src/board/Card.module.css', import.meta.url),
    'utf8',
  );
  const rail = /\.card::before\s*\{([^}]+)\}/.exec(css)?.[1];
  expect(rail).toMatch(/width:\s*var\(--size-rail\);/);
  for (const edge of ['top', 'bottom', 'left'])
    expect(rail).toContain(`${edge}: calc(-1 * var(--size-hairline));`);
});

it('centres fitting board columns safely and retains horizontal overflow scrolling', () => {
  const css = readFileSync(
    new URL('../packages/web/src/board/Board.module.css', import.meta.url),
    'utf8',
  );
  const main = /\.main\s*\{([^}]+)\}/.exec(css)?.[1];
  expect(main).toMatch(/justify-content:\s*safe center;/);
  expect(main).toMatch(/overflow-x:\s*auto;/);
});

const inset = (side: string) => `env(safe-area-inset-${side}, 0px)`;
const sides = (top: string, right: string, bottom: string, left: string) =>
  [top, right, bottom, left].join(' ');
const sideMax = (token: string, side: string) => `max(var(${token}), ${inset(side)})`;

const MEDIUM = '@media (max-width: 1180px) {';

/**
 * The declarations of every rule naming `selector`, wide (before any breakpoint block), medium
 * (inside the breakpoints.medium block, which comes before the narrow one) or narrow (inside the
 * breakpoints.narrow block), merged in source order as the cascade applies them.
 */
function declarations(
  file: string,
  selector: string,
  narrow: boolean | 'medium',
): Record<string, string> {
  const css = readFileSync(new URL(`../packages/web/src/${file}`, import.meta.url), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const [above = '', inside = ''] = css.split('@media (max-width: 760px) {');
  const [wide = '', medium = ''] = above.split(MEDIUM);
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rule = new RegExp(`(?<=^|[{},])\\s*${escaped}\\s*(?:,[^{}]*)?\\{([^}]+)\\}`, 'g');
  const block = narrow === 'medium' ? medium : narrow ? inside : wide;
  const bodies = [...block.matchAll(rule)].map((m) => m[1] ?? '');
  expect(bodies.length, `${file} ${selector}`).toBeGreaterThan(0);
  return Object.fromEntries(
    bodies.flatMap((body) =>
      [...body.matchAll(/([\w-]+):\s*([^;]+);/g)].map((m) => [
        m[1] ?? '',
        (m[2] ?? '').replace(/\s+/g, ' '),
      ]),
    ),
  );
}

it('keeps the header, its project list, status bar, columns, side panel, modal and popover clear of the safe-area insets', () => {
  const header = (space: string) =>
    sides(inset('top'), sideMax(space, 'right'), '0', sideMax(space, 'left'));
  const bar = (space: string) =>
    sides('0', sideMax(space, 'right'), inset('bottom'), sideMax(space, 'left'));
  const all = sides(inset('top'), inset('right'), inset('bottom'), inset('left'));
  expect(declarations('board/Header.module.css', '.header', false)).toMatchObject({
    height: `calc(var(--size-header) + ${inset('top')})`,
    padding: header('--space-6'),
  });
  expect(declarations('board/Header.module.css', '.header', true).padding).toBe(
    header('--space-3'),
  );
  expect(declarations('board/StatusBar.module.css', '.bar', false)).toMatchObject({
    'min-height': `calc(var(--size-statusbar) + ${inset('bottom')})`,
    padding: bar('--space-6'),
  });
  expect(declarations('board/StatusBar.module.css', '.bar', true).padding).toBe(bar('--space-3'));
  // The scrollport itself is inset, so it clips at the notch; its padding stays the tokens.
  expect(declarations('board/Board.module.css', '.main', false)).toMatchObject({
    'margin-left': inset('left'),
    'margin-right': inset('right'),
    padding: 'var(--space-4) var(--space-6)',
  });
  expect(declarations('board/Board.module.css', '.main', true)).toEqual({
    padding: 'var(--space-3)',
  });
  const panel = 'ds/SidePanel/SidePanel.module.css';
  expect(declarations(panel, '.root', false).inset).toBe(
    sides(
      `calc(var(--size-header) + ${inset('top')})`,
      '0',
      `calc(var(--size-statusbar) + ${inset('bottom')})`,
      '0',
    ),
  );
  expect(declarations(panel, ".surface[data-side='right']", false)['padding-right']).toBe(
    inset('right'),
  );
  expect(declarations(panel, ".surface[data-side='left']", false)['padding-left']).toBe(
    inset('left'),
  );
  expect(declarations(panel, '.surface[data-side]', true).padding).toBe(all);
  const modal = 'ds/Modal/Modal.module.css';
  expect(declarations(modal, '.surface', false)).toMatchObject({
    top: sideMax('--space-8', 'top'),
    bottom: sideMax('--space-8', 'bottom'),
    left: sideMax('--space-6', 'left'),
    right: sideMax('--space-6', 'right'),
  });
  expect(declarations(modal, '.surface', true)).toMatchObject({ inset: '0', padding: all });
  expect(declarations('board/Header.module.css', '.list', true)).toMatchObject({
    left: sideMax('--space-3', 'left'),
    right: sideMax('--space-3', 'right'),
  });
  // Popover width, left clamp and bottom room all read these edges (web-popover.test.ts).
  expect(declarations('ds/Popover/Popover.module.css', '.root', false)).toMatchObject({
    '--popover-edge-left': sideMax('--space-2', 'left'),
    '--popover-edge-right': sideMax('--space-2', 'right'),
    '--popover-edge-bottom': sideMax('--space-2', 'bottom'),
  });
});

it('places the flow tabs and the search in the header: centered wide, after the tabs on medium, row 2 on narrow', () => {
  const header = 'board/Header.module.css';
  // Equal halves around a fixed-width search keep it in the middle of the header.
  expect(declarations(header, '.lead', false)).toMatchObject({ flex: '1 1 0', 'min-width': '0' });
  expect(declarations(header, '.right', false)).toMatchObject({
    flex: '1 1 0',
    'justify-content': 'flex-end',
  });
  expect(declarations(header, '.search', false)).toMatchObject({
    flex: 'none',
    width: 'var(--size-search)',
  });
  expect(declarations(header, '.lead', 'medium')).toMatchObject({ flex: '0 1 auto' });
  expect(declarations(header, '.search', 'medium')).toMatchObject({
    flex: '0 1 var(--size-search)',
  });
  expect(declarations(header, '.header', true)).toMatchObject({
    'flex-wrap': 'wrap',
    height: 'auto',
  });
  expect(declarations(header, '.lead', true)).toMatchObject({ display: 'contents' });
  // Row 1: the switcher takes the room left, so a long id truncates instead of wrapping.
  expect(declarations(header, '.switcher', true)).toMatchObject({
    flex: '1 1 0',
    'justify-content': 'start',
  });
  expect(declarations(header, '.right', true)).toMatchObject({ order: '1', flex: 'none' });
  // A full-width break after the inbox puts the tabs on row 2 even when they would fit on row 1.
  expect(declarations(header, '.header::after', true)).toMatchObject({
    order: '1',
    'flex-basis': '100%',
  });
  expect(declarations(header, '.tabs', true)).toMatchObject({ order: '2' });
  const search = declarations(header, '.search', true);
  expect(search).toMatchObject({ order: '3', flex: '1 1 0', 'min-width': '0' });
  // The search shows on narrow, unlike before.
  expect(search).not.toHaveProperty('display');
  expect(
    readFileSync(new URL(`../packages/web/src/${header}`, import.meta.url), 'utf8'),
  ).not.toMatch(/\.(?:mode|filter|spacer)\b/);
});

it('narrows a reviews column between its two tokens and clamps a request title to two lines', () => {
  expect(declarations('board/ReviewsBoard.module.css', '.column', false)).toMatchObject({
    flex: '1 1 var(--size-column)',
    'min-width': 'var(--size-column-min)',
    'max-width': 'var(--size-column)',
  });
  // On narrow a column keeps its width and the board scrolls; the wide minimum would be wider.
  expect(declarations('board/ReviewsBoard.module.css', '.column', true)).toEqual({
    flex: 'none',
    width: 'var(--size-column)',
    'min-width': '0',
  });
  expect(declarations('board/RequestCard.module.css', '.title', false)).toMatchObject({
    display: '-webkit-box',
    overflow: 'hidden',
    '-webkit-line-clamp': 'var(--lines-request)',
  });
  // Only the author shortens: the round, the head, a Done reason and the age stay whole.
  const card = 'board/RequestCard.module.css';
  expect(declarations(card, '.who', false)).toEqual({ display: 'flex', 'min-width': '0' });
  expect(declarations(card, '.author', false)).toEqual({
    'min-width': '0',
    overflow: 'hidden',
    'white-space': 'nowrap',
    'text-overflow': 'ellipsis',
  });
  expect(declarations(card, '.whole', false)).toEqual({ flex: 'none', 'white-space': 'pre' });
  expect(declarations(card, '.age', false)).toMatchObject({ flex: 'none' });
  // The figures line wraps beside the board, clear of a landscape notch.
  const figures = declarations('board/ReviewsBoard.module.css', '.figures', false);
  expect(figures.padding).toBe(
    sides(
      'var(--space-1-5)',
      sideMax('--space-6', 'right'),
      'var(--space-1-5)',
      sideMax('--space-6', 'left'),
    ),
  );
  expect(figures).not.toHaveProperty('white-space');
  expect(declarations('board/ReviewsBoard.module.css', '.figures', true)).toEqual({
    'padding-right': sideMax('--space-3', 'right'),
    'padding-left': sideMax('--space-3', 'left'),
  });
});

it('writes every env() in the web shell as a safe-area inset with a 0px fallback', () => {
  const root = new URL('../packages/web/src/', import.meta.url);
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) =>
    /\.(?:css|tsx?)$/.test(file),
  );
  const uses = files.flatMap((file) =>
    [...readFileSync(new URL(file, root), 'utf8').matchAll(/env\([^)]*\)/g)].map((m) => [
      file,
      m[0],
    ]),
  );
  expect(uses.length).toBeGreaterThanOrEqual(5);
  for (const [file, use] of uses)
    expect(use, file).toMatch(/^env\(safe-area-inset-(?:top|right|bottom|left), 0px\)$/);
});

it('gives task blocks a toned rail and band, hides the folded part and right-aligns Collapse', () => {
  const css = readFileSync(
    new URL('../packages/web/src/board/TaskView.module.css', import.meta.url),
    'utf8',
  );
  const rule = (selector: string) =>
    new RegExp(
      `(?:^|[}/])\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]+)\\}`,
    ).exec(css)?.[1];
  // Author `display: contents` beats the UA `[hidden]` rule unless this one restores it.
  expect(rule('.rest')).toMatch(/display:\s*contents;/);
  expect(rule('.rest[hidden]')).toMatch(/display:\s*none;/);
  expect(rule('.mine')).toContain('border-left: var(--size-rail) solid var(--color-you-bg);');
  expect(rule('.agent')).toContain(
    'border-left: var(--size-rail) solid var(--color-status-working);',
  );
  expect(rule('.mine .band')).toContain('background: var(--color-fill-attention);');
  expect(rule('.agent .band')).toContain('background: var(--color-fill-working);');
  expect(rule('.band')).toContain('background: var(--color-bg-elevated);');
  expect(rule('.band')).toContain(
    'border-bottom: var(--size-hairline) solid var(--color-border-default);',
  );
  expect(rule('.foot > button')).toMatch(/margin-left:\s*auto;/);
  expect(css).not.toContain('.forYou');
});

it('times the moved tint by --duration-pulse in CSS and in the timer, without it under reduced motion', () => {
  const read = (file: string) =>
    readFileSync(new URL(`../packages/web/src/${file}`, import.meta.url), 'utf8');
  const pulse = /--duration-pulse:\s*([\d.]+)s;/.exec(read('ds/tokens.css'))?.[1];
  const timer = /export const ORDER_TINT_MS = (\d+);/.exec(read('board/ColumnOrder.tsx'))?.[1];
  expect(pulse).toBeDefined();
  expect(Number(timer)).toBe(Number(pulse) * 1000);
  const css = read('board/Card.module.css');
  const [wide = '', reduced = ''] = css.split('@media (prefers-reduced-motion: reduce) {');
  expect(/\.wrap\[data-moved\] > \.card\s*\{([^}]+)\}/.exec(wide)?.[1]).toMatch(
    /animation:\s*moved var\(--duration-pulse\) ease-out;/,
  );
  expect(/\.wrap\[data-moved\] > \.card\s*\{([^}]+)\}/.exec(reduced)?.[1]).toMatch(
    /animation:\s*none;/,
  );
});

it('keeps the drop line above the first card inside the column scrollport', () => {
  // Between cards the line sits in the card gap, centred by its negative margins.
  expect(declarations('board/Columns.module.css', '.dropLine', false)).toMatchObject({
    height: 'var(--size-rail)',
    margin: 'calc(-1 * var(--space-1)) 0',
  });
  // As the first child of .body or .groupCards a negative top margin would clip it.
  expect(declarations('board/Columns.module.css', '.dropLine:first-child', false)).toEqual({
    margin: '0 0 calc(-1 * var(--space-2))',
  });
  expect(declarations('board/Columns.module.css', '.body', false).padding).toBe(
    'calc(2 * var(--space-0-25))',
  );
  expect(declarations('board/Columns.module.css', '.groupCards', false).gap).toBe('var(--space-2)');
});

it('keeps the drop line below the last card inside a scrolled column', () => {
  // Scrolled to the bottom, the last card ends one padding above the scrollport edge. The gap
  // plus the shared negative top margin would put the line below that edge, so as the last
  // child of .body or .groupCards it takes the whole gap back and sits right under the card.
  expect(declarations('board/Columns.module.css', '.dropLine:last-child', false)).toEqual({
    margin: 'calc(-1 * var(--space-2)) 0 0',
  });
  expect(declarations('board/Columns.module.css', '.body', false)).toMatchObject({
    gap: 'var(--space-2)',
    padding: 'calc(2 * var(--space-0-25))',
  });
  expect(declarations('board/Columns.module.css', '.groupCards', false).gap).toBe('var(--space-2)');
});

it('keeps each visually hidden status line inside the scrollport of its column', () => {
  // An absolute .hidden without top or left sits at its static place; with no positioned
  // ancestor inside the scrollport it is placed against the page, so a Manual part's line under
  // the cards of a folded, overflowing stack grows the page (#1025).
  for (const box of ['.groupSection', '.column', '.groupWarn'])
    expect(declarations('board/Columns.module.css', box, false).position, box).toBe('relative');
  const hidden = declarations('board/Columns.module.css', '.hidden', false);
  expect(hidden).toMatchObject({ position: 'absolute', 'clip-path': 'inset(50%)' });
  expect(hidden).not.toHaveProperty('display');
});

it('wraps a narrow Done row so its hold chip stays inside the column', () => {
  // A long key, the age and the never-shrunk chip outgrow a 248px column even with the title at
  // zero: the row wraps the chip to its own line. A title of basis 0 never wraps it, so a row
  // that fits stays one line with its title ellipsised (#1064).
  expect(declarations('board/Columns.module.css', '.doneRow', false)).toMatchObject({
    display: 'flex',
    'flex-wrap': 'wrap',
  });
  expect(declarations('board/Columns.module.css', '.doneTitle', false)).toMatchObject({
    flex: '1 1 0',
    'min-width': '0',
    'white-space': 'nowrap',
    'text-overflow': 'ellipsis',
  });
  // The unknown-column row stacks its parts, so the chip has its own line there already.
  expect(declarations('board/Columns.module.css', '.unknownRow', false)).toMatchObject({
    'flex-direction': 'column',
    'overflow-wrap': 'anywhere',
  });
});

it('draws a pending submit with a dashed grey rail, and attention once it is overdue', () => {
  const card = 'board/Card.module.css';
  const dashed = declarations(card, ".wrap[data-turn='wait'] .card::before", false).background;
  for (const kind of ['submit', 'overdue'])
    expect(declarations(card, `.wrap[data-turn='${kind}'] .card::before`, false).background).toBe(
      dashed,
    );
  expect(dashed).toContain('repeating-linear-gradient');
  // The confirming line keeps the default tertiary `--c` and age colour of `.wrap` and `.age`.
  const css = readFileSync(new URL(`../packages/web/src/${card}`, import.meta.url), 'utf8');
  expect(css).not.toMatch(/\.wrap\[data-turn='submit'\]\s*[,{]/);
  expect(css).not.toMatch(/\.age\[data-kind='submit'\]/);
  expect(declarations(card, ".wrap[data-turn='overdue']", false)['--c']).toBe(
    'var(--color-status-attention)',
  );
  expect(declarations(card, ".age[data-kind='overdue']", false).color).toBe(
    'var(--color-status-attention)',
  );
});
