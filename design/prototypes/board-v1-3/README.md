# Board V1.3 prototype

The board card's submit line, on the design system kit: with no open turn, a submit of the task's
current column that waits to be confirmed takes the turn line's place. It reads
`submit <sha7> confirming · <age>`, then `submit <sha7> not confirmed · <age>` once the
confirmation window has passed.

The column and the card are simplified stand-ins for the app's own (`packages/web/src/board/Card.tsx`);
they are not proposals, are left out of "Proposed parts", and the app keeps its own. Only the submit
line is new.

## Kit

Built on the kit of commit `KIT_COMMIT` (`BUILD.json`: `"dirty": false`). Exports used: `Icon`,
`React`, `ReactDOM`, `StatusDot`, `ThemeSwitch`, `focusRing`, `quiet`.

## Run

```bash
pnpm ds:build
python3 -m http.server 4391 --bind 127.0.0.1 --directory design
```

Open `http://127.0.0.1:4391/prototypes/board-v1-3/`. Stop the server when done.

## States

Add `&theme=light` or `&theme=dark` to any state; the default, and any other value, is dark. The
theme switch in the bottom bar changes the theme in place. An unknown `state` opens `no-pr`.

| State                                                                        | URL                                       |
| ---------------------------------------------------------------------------- | ----------------------------------------- |
| No PR: `no PR yet`, then `submit 3f9c2a7 confirming · 5m`, dashed grey rail  | `/prototypes/board-v1-3/?state=no-pr`     |
| PR linked: the four PR cells, then `submit 8a41e0c confirming · 12m`         | `/prototypes/board-v1-3/?state=pr-linked` |
| Overdue: `no PR yet`, then `submit c07d5e2 not confirmed · 40m`, yellow rail | `/prototypes/board-v1-3/?state=overdue`   |

Narrow screen: the same URLs at 375px wide; the column takes `--size-column` there.

Overdue differs from confirming only in the dot (hollow `warn` in place of `unknown`), the rail
colour, the age colour and the words. Hovering the line shows its tooltip: the full SHA, the submit
time and, once overdue, the end of the confirmation window.

## Proposed parts

| Part        | Class                  | Why proposed                                                                   |
| ----------- | ---------------------- | ------------------------------------------------------------------------------ |
| Submit line | `proposed-submit-line` | No submit line in the app; it takes the turn line's place when no turn is open |

The dot inside the line is `DS.StatusDot`, and the build uses that export. `proto.css` declares no
`--proposed-*` value: every visual value is a token.

## Fixture

`fixture.json` holds invented rows: no real people, hosts or tasks. `submission.pendingUntil` is the
new shape of the `status.get` row; `now` is fixed so the ages and the overdue state do not drift.
