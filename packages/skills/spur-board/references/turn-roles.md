# Turn roles

- Dev worker: ack, then keyed `board submit <turn> <sha>` for the PR head right after the push, not waiting for CI. Answer each external comment the turn hands you with a new head or a reasoned reply; a reply alone submits the same head.
  Re-request review only from reviewers whose threads your push closed.
  If returns repeat the same mechanism, fix the class once; one table test for variants.
  Code a finding only if it breaks the task's goal in its target setup or regresses the release,
  whatever its severity; else under PR Risk with a thread reply, no code. Unclear scope: keyed
  `board ask <task> <text>` first.
- Column orchestrator: ack, then keyed `board submit <turn> <sha>` for the reviewed head, or
  `board return <turn> <reason>` with changes for Dev. Never push.
  `agent-review`: [review flow](review-flow.md).
- Done wrap-up: ack, wrap up, keyed `board submit <turn> <sha>` at its `head`
  (null, no PR: `--reason <text>`).
- Operator (token or project session): keyed `board inbox ack <entries>`
  with a T<number> from `board inbox operator` or `board task <task>` takes
  an operator or open orchestrator turn, taken or not (reviews: `takeover_required`);
  then submit or return.
