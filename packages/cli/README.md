# spur-board

A kanban for agent-driven development on top of [Spur](https://github.com/ashugaev/spur): a
local daemon that tracks tasks across GitHub, Jira and agent sessions, a `board` CLI and MCP
server for agents, and optionally Slack for the human operator.

Work is tracked in [GitHub Issues](https://github.com/AnDeVerin/spur-board/issues).

## Reviews flow

Optionally, the Board also hands the review of other authors' pull requests to an agent. Each
open pull request that asks for a review from the reviewer account or a team you list becomes a
task on the project's **Reviews** board, unless a dev task already holds that pull request. A
review orchestrator runs the rounds, the reviewer agent posts its review on GitHub by itself,
approvals included, and **Take over…** makes you the reviewer. Enable it only for repositories
whose pull request authors you trust.

![The Reviews board, dark theme: requests in Review, Yours, Author, Approved and Done, cards with the pull request number, title and author and, where they apply, the round, head commit, verdict and findings, and drafts last in Review and Author](https://raw.githubusercontent.com/AnDeVerin/spur-board/main/docs/images/reviews-dark.png)

<img src="https://raw.githubusercontent.com/AnDeVerin/spur-board/main/docs/images/reviews-light.png" width="480" alt="The same Reviews board, light theme">

![The request view of a re-requested pull request: Take over and New round buttons, Facts with state, round, head, last verdict and who acts next, two rounds, Why it is here and the open agent-review turn](https://raw.githubusercontent.com/AnDeVerin/spur-board/main/docs/images/reviews-request.png)

It starts in `shadow` mode, where no round runs; `mode: on` hands the rounds to the agent. Read
the [full section](https://github.com/AnDeVerin/spur-board#reviews-flow), the
[reviews flow](https://github.com/AnDeVerin/spur-board/blob/main/docs/how-board-works-reviews.md)
and its
[setup and limits](https://github.com/AnDeVerin/spur-board/blob/main/docs/how-board-works-reviews-setup.md),
[review rounds](https://github.com/AnDeVerin/spur-board/blob/main/docs/how-board-works-rounds.md)
and the [Reviews board](https://github.com/AnDeVerin/spur-board/blob/main/docs/web-ui-reviews.md).

## What it needs

Linux with systemd user services and `flock` (util-linux), Node 24.12+ (24.x) or 26.x, a running
[Spur](https://github.com/ashugaev/spur) 1.53.0 or newer, a GitHub token (a classic personal
access token with the scopes listed in
[SETUP.md](https://github.com/AnDeVerin/spur-board/blob/main/SETUP.md#configuration-and-secrets)),
Jira credentials for Jira projects, and optionally a Slack app. The optional web console has no
login of its own and needs an authenticating reverse proxy or an SSH tunnel to reach it from
another machine. A machine that only runs an agent and its skills needs Node and npm, not
systemd or `flock`
([agents on another machine](https://github.com/AnDeVerin/spur-board/blob/main/docs/session-providers.md#agents-on-another-machine)).

## Start here

1. [Overview](https://github.com/AnDeVerin/spur-board/blob/main/docs/overview.md): what the
   Board does and how tasks move through its columns.
2. [Quickstart](https://github.com/AnDeVerin/spur-board/blob/main/docs/quickstart.md): from zero
   to a first task in Done with the minimal example.
3. [SETUP.md](https://github.com/AnDeVerin/spur-board/blob/main/SETUP.md): every install step,
   file location and command.
4. [Configuration reference](https://github.com/AnDeVerin/spur-board/blob/main/docs/configuration.md):
   every `config.yaml` field and secret.
5. [TROUBLESHOOTING.md](https://github.com/AnDeVerin/spur-board/blob/main/TROUBLESHOOTING.md):
   doctor checks and their fixes.
6. [Docs index](https://github.com/AnDeVerin/spur-board/blob/main/docs/README.md): the guides for
   users and contributors.

## Setup with an agent

Ask your agent to check whether `spur-board-setup` is already installed. If it is missing, the
agent asks your approval to write its skill folders before running
`npx -y spur-board@latest skills install`. It then reads the installed `spur-board-setup` skill
and follows it through a green `board doctor`. With Slack, it then waits for the live
announcement in the feed; without Slack, it checks the web inbox or `board status`. The agent
checks state before each action, asks one question at a time, and asks before changing package,
config, secret, service, token, skill-folder, or project-checkout state or enabling lingering. You
supply Jira and GitHub tokens, and the Slack app if you use Slack, through private local input;
never paste tokens into chat.

## License

[MIT](https://github.com/AnDeVerin/spur-board/blob/main/LICENSE)
