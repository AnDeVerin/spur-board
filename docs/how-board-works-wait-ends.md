# How a turn wait ends

Part of [Turn waits](how-board-works-waits.md).

## How a wait ends

| Outcome     | When                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| `woken`     | its time ran out; an agent holder is rung                                                                                |
| `limit`     | its time ran out and the turn's waits reached a limit; an agent holder is rung                                           |
| `ended`     | the operator ended it early; an agent holder is rung                                                                     |
| `submitted` | the holder submitted the turn                                                                                            |
| `closed`    | a return, move, correction, archive or other close; a take or takeover; a new wait; the holder's session ended (no ring) |

A new head on a turn that stays open does not end the wait. History lists `turn_wait_started`
and `turn_wait_ended`; a close that ends a wait lists the end before `turn_closed`.

## Limits

Waits are counted per turn over its whole life, and a take or a replacement keeps the count:

- `health.turnWait.maxWaits` (default 8): waits one turn may start.
- `health.turnWait.maxTotalMs` (default 7200000, two hours): total time the waits of one turn may
  last. A wait is cut to the time left, and ends `limit` when it uses it up.

Past either limit `board wait` answers `turn_wait_limit` and writes nothing: submit or return the
turn instead. The holder keeps the turn, and the operator gets one item:

<!-- prettier-ignore-start -->
| Kind | Condition | Action | Severity | Clears when | URL |
| --- | --- | --- | --- | --- | --- |
| `board_observation` `turn-wait:` | an open turn that is not waiting has used its waits; the text reads `<KEY>: turn T<n> has waited <total> for <reason>` | check the holder session, then close the item; for a turn the operator token holds, check the task, then close the item | attention | the turn closes or you close the item | stored target |
<!-- prettier-ignore-end -->

A [hold](how-board-works-holds.md) is not a wait and adds nothing to the limits. A hold that
silences the turn raises no `turn-wait:` item.

## Spur blind during a wait

While Spur is blind the Board holds a `stuck-turn:` item raised before the wait; it clears on the
first reconcile after Spur reports again. A wake ring due meanwhile waits for Spur too.
