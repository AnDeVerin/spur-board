# Board V1.4 prototype

A session provider (a `sessions:<name>` source) always has its status bar button and services
box, as spur does: `<name>: polling` with the ok dot when healthy, the source's own word when
not, and `unknown` with a hollow dot while the daemon does not answer. Below 760px wide the
`board <version>` text hides while the bar has a provider button, so the bar stays on one line;
without a provider the bar is as before at every width.

The status bar and the services panel are simplified stand-ins of the app's `StatusBar.tsx` and
`ServicesPanel.tsx` (`packages/web/src/board/`), built from kit exports; they are not proposals
and the app keeps its own. The board above the bar is a placeholder.

## Kit

Built on the kit of commit `c3a86fc` (`BUILD.json`: `"dirty": false`). Exports used: `HoverMenu`,
`Icon`, `KeyValueBox`, `Meter`, `React`, `ReactDOM`, `SidePanel`, `StatusDot`, `focusRing`,
`quiet`.

## Run

```bash
pnpm ds:build
python3 -m http.server 4391 --bind 127.0.0.1 --directory design
```

Open `http://127.0.0.1:4391/prototypes/board-v1-4/`. Stop the server when done.

## States

Add `&theme=light` or `&theme=dark` to any URL; dark is the default. Add `&open=services` to
open the services panel; a bar button also opens it and scrolls to its box. The Theme menu in
the bar changes the theme in place. An unknown `state` opens `healthy`. Open any state at 390px
wide for the narrow bar: the version is hidden in every state but `none`.

| State                                                                     | URL                                         |
| ------------------------------------------------------------------------- | ------------------------------------------- |
| Healthy: `provider: polling`, ok dot, its box with the spur source rows   | `/prototypes/board-v1-4/?state=healthy`     |
| Blind: `provider: blind: auth`, error tone, its box with a Blind row      | `/prototypes/board-v1-4/?state=blind`       |
| Daemon down: daemon `no answer since 14:05`, every other button `unknown` | `/prototypes/board-v1-4/?state=daemon-down` |
| Two providers: `provider` then `relay`, both ok, host dot on the trigger  | `/prototypes/board-v1-4/?state=two`         |
| No provider: the bar as before, version shown at every width              | `/prototypes/board-v1-4/?state=none`        |
| Any state with the services panel open                                    | `&open=services`                            |

In `daemon-down` every box but the daemon's reads "Unknown while the daemon does not answer."
and the trigger has no host dot.

## Proposed parts

None: every part is a kit export or a stand-in of an app part.

## Fixture

`fixture.json` holds invented data: the daemon version and times, host readings, the
Slack, GitHub, Spur and Jira health, the providers `provider` and `relay`, a `blind: auth`
variant and one project, `demo`. No real people, hosts or tasks.
