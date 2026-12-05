# Stand roles

- `operator` carries the stand's operator token and no session.
- `worker` carries a session of the worker project `stand-worker`; `orchestrator` a session of
  `stand-qa`, the orchestrator of the stand's `qa` column, and of Review in the `dispatch-*`
  scenarios; also of Product Review and Ready to Merge in `dispatch-new-head-in-ready-to-merge`
  and `dispatch-ci-red-new-head-in-product-review`.
- `curator` carries a session of `stand-curator`, the stand project's curator only in the curator
  scenarios; elsewhere its calls are refused.
- In `curator-across-projects`, `stand-curator` is also the board-wide operator: `--as curator`
  has operator rights in `stand-jira`, whose own curator is `stand-jira-curator` (no role
  session), and only curator rights in `stand`, so `board task archive` of a `stand` task is
  refused there. Its `stand-jira` dispatcher is on and STAND-1 waits in Dev, linked to the
  `stand-worker` session `stand-jira-worker` (no role session), so that Dev column has a head.
- After `dispatch-dead-executor`, `--as worker` answers `forbidden`: its session is killed.
- After `curator-absent`, the curator session is killed.
