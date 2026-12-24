# spur-board

**spur-board** — where your coding agents work together, and you stay in charge. Workers,
reviewers and orchestrators pass tasks through columns with clear gates; the Board hands each turn
to the right agent and brings you only what needs a human.

[![npm](https://img.shields.io/npm/v/spur-board)](https://www.npmjs.com/package/spur-board)
[![CI](https://img.shields.io/github/actions/workflow/status/AnDeVerin/spur-board/ci.yml?branch=main&event=push&label=CI)](https://github.com/AnDeVerin/spur-board/actions/workflows/ci.yml?query=branch%3Amain)
[![License](https://img.shields.io/github/license/AnDeVerin/spur-board)](LICENSE)
[![Node](https://img.shields.io/node/v/spur-board)](packages/cli/package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-20232A?logo=react&logoColor=61DAFB)](https://react.dev/)
[![Vite](https://img.shields.io/badge/Vite-646CFF?logo=vite&logoColor=white)](https://vite.dev/)
[![SQLite](https://img.shields.io/badge/SQLite-003B57?logo=sqlite&logoColor=white)](https://sqlite.org/)
[![MCP](https://img.shields.io/badge/MCP-000000?logo=modelcontextprotocol&logoColor=white)](https://modelcontextprotocol.io/)

![The Board in the dark theme: tasks in To Do, Dev, Review, Ready to Merge and Done, with pull request checks, turns and a question to the operator on the cards](docs/images/board-dark.png)

Light theme too:

<img src="docs/images/board-light.png" width="480" alt="The same Board in the light theme">

Work is tracked in [GitHub Issues](https://github.com/AnDeVerin/spur-board/issues).

## For agents

Each column has one executor: the task's worker, a column orchestrator such as a reviewer, a
curator, or the operator. Gates decide when a task moves on: an open pull request, passing checks,
no conflict, handled feedback and review marks. With the dispatcher on, the Board moves the task
and hands the next executor a turn; in shadow mode it only records where tasks would go. The agent
that takes a turn submits it, or returns it to Dev with findings. Questions are blocks: they go to
the column orchestrator, then the curator, then you. Agents work through the `board` CLI or its MCP
server from their Spur sessions.

## For the operator

An optional web console shows the Board, with pull request checks, the turn and the blocks on each
card. The task view explains **Why it is here**: the exit conditions, holds, the open turn and the
blocks. The inbox gathers what waits for you across projects. The services panel shows the health
of the daemon, the host, Slack when configured, GitHub, Spur and Jira. Pick a light, dark or auto theme. Answer
questions and follow up from the browser, a Slack thread or the CLI; add comments from the browser
or the CLI.

## Reviews flow

Optionally, the Board also hands the review of other authors' pull requests to an agent. Each open
pull request in the project repos that asks for a review from the reviewer account (by default
your GitHub login) or a team you list becomes a task on the project's **Reviews** board, with the
columns Review, Yours, Author, Approved and Done; while a dev task holds that pull request, the
request adds a line to that dev task's History instead. A due round goes to a review orchestrator
as a turn; the reviewer agent posts its review on GitHub by itself, approvals included, and the
round report brings the verdict and findings back to the Board. **Take over…** makes you the
reviewer: the agent starts no more rounds, and a running round is asked to stop, shown as
`cancelling the round…` until the orchestrator confirms; a review posted before the stop reached
the reviewer stays on GitHub. **New round…** starts a round on the head, or queues one behind a
running one, and hands a request you own back to the agent; it is off on a draft and in `shadow`,
among other cases. Enable it only for repositories whose pull request authors you trust.

![The Reviews board, dark theme: requests in Review, Yours, Author, Approved and Done, cards with the pull request number, title and author and, where they apply, the round, head commit, verdict and findings, and drafts last in Review and Author](docs/images/reviews-dark.png)

<img src="docs/images/reviews-light.png" width="480" alt="The same Reviews board, light theme">

The number on a card opens the pull request on GitHub; the rest of the card opens the request
view, with the facts, every round with its verdict and a link to its review on GitHub, each shown
when there is one, why the request is where it is, and the two actions.

![The request view of a re-requested pull request: Take over and New round buttons, Facts with state, round, head, last verdict and who acts next, two rounds, Why it is here and the open agent-review turn](docs/images/reviews-request.png)

To switch it on, add `projects[].flows.reviews` with an orchestrator for the `agent-review`
column and restart the daemon. It starts in `shadow`: requests show on the Reviews board, and no
round runs. Once they land where you expect and the reviewer agent posts as the reviewer account,
set `mode: on` and restart. A switch back to `shadow` and a restart is the emergency stop: it
closes the flow's turns but does not stop a reviewer that is already running, so stop that
reviewer too and make sure it posts nothing more. Read the
[reviews flow](docs/how-board-works-reviews.md), its [setup and limits](docs/how-board-works-reviews-setup.md),
[review rounds](docs/how-board-works-rounds.md), the [Reviews board](docs/web-ui-reviews.md) and
the [configuration example](docs/configuration.md#example-review-pull-requests-of-other-authors).

## What it needs

Linux with systemd user services and `flock` (util-linux), Node 24.12+ (24.x) or 26.x, a running
[Spur](https://github.com/ashugaev/spur) 1.53.0 or newer, a GitHub token (a classic personal
access token with the scopes listed in [SETUP.md](SETUP.md#configuration-and-secrets)), Jira
credentials for Jira projects, and optionally a Slack app. The optional web console has no login
of its own and needs an authenticating reverse proxy or an SSH tunnel to reach it from another
machine. A machine that only runs an agent and its skills needs Node and npm, not systemd or
`flock` ([agents on another machine](docs/session-providers.md#agents-on-another-machine)).

## Start here

1. [Overview](docs/overview.md): what the Board does and how tasks move through its columns.
2. [Quickstart](docs/quickstart.md): from zero to a first task in Done with the minimal example.
3. [SETUP.md](SETUP.md): every install step, file location and command.
4. [Configuration reference](docs/configuration.md): every `config.yaml` field and secret.
5. [Docs index](docs/README.md): the guides for users and contributors.

## Get started

### Set up with an agent

Give your agent this command:

```sh
npx -y spur-board@latest skills install
```

Then ask it to use the `spur-board-setup` skill. It checks the installation, asks for missing
choices one at a time, and finishes with a green `board doctor`. Enter tokens through a private
local method, never in chat.

### Set up by hand

1. Install the package with the Node executable visible to Spur sessions.
2. Put configuration and tokens in private local files. Slack is optional: create the Slack app
   only if you want questions and the feed in Slack.
3. Install the user service, install the agent skills, and run the doctor checks.

Follow [SETUP.md](SETUP.md) for the commands and file locations. Use
[TROUBLESHOOTING.md](TROUBLESHOOTING.md) when a check fails.
[examples/minimal](examples/minimal/) holds a complete Slack-free config, Spur projects and
prompts for one repository with Todo, Dev, Review and Done.
[Quickstart](docs/quickstart.md) walks that example from zero to a first task in Done.

## Reference

- [CLI commands](docs/cli.md), [configuration](docs/configuration.md), and the [docs index](docs/README.md)
- [Changelog](CHANGELOG.md): read it before an upgrade with `board update`; versions follow
  [CONTRIBUTING.md](CONTRIBUTING.md#versions-and-the-changelog)
- [How the Board works](docs/how-board-works.md) and the [web UI](docs/web-ui.md)
- [Live Slack conformance](packages/gateway-testkit/README.md#live-slack-conformance) for
  maintainers
- [MIT license](LICENSE)
- [Contributing](CONTRIBUTING.md) and the [security policy](SECURITY.md)
