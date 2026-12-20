# ADR 0115: Reads outside a transaction let the event loop turn

Status: implemented
Proven by: test/lagrange-backend-read-turns.test.js

## Finding

Bead `lagrange-images-9z7p`, found through `lagrange-images-c3tz`. Core runs inside the application
process. When this process's own replica answers a query, the answer arrives without the event loop
turning once, so a long run of awaited reads (`await` in a loop, as in `exportGraphBundle`) holds back
every timer. One of them is Core's raft clock. Its peers hear nothing, elect another leader, and the
transaction that follows is aborted. When a peer leads the table, each read waits for a socket and
nothing is held back.

The retry of ADR 0105 recovers the aborted release. It removes neither the stall nor the leader move.

## Decision

1. **One owner: `LagrangeBackend`.** `get`, `scan`, `readStream` and `streamHead` first wait for one real
   turn of the event loop (`setImmediate`: timers, sockets and immediates run) when none of them has
   waited for one in the last 10 ms. Callers, traversals and fixtures do not schedule anything.
   `Promise.resolve()` is not a turn.
2. **Concurrent reads share the turn.** With one each, every chain would be released for a full interval
   within the same turn.
3. **Never inside a transaction**, whose claims Core holds meanwhile.
4. **The query is sent in the same step as the check of the backend's state**, after any turn, with nothing
   awaited between the two. A read that waited while the backend stopped, or began to stop, is refused and
   sends nothing. A read that need not wait is sent before the call returns, as before this rule; new is
   that it too is refused once the backend began to stop.
   `prefix` and `afterRevision` are taken at the call.
5. **10 ms is fixed**, half of Core's 20 ms raft tick. No option, environment variable or caller changes it.
   It decides when a read waits for a turn. It is not a bound on how late a timer fires: one long query, or
   work that does not read, still delays timers.

This covers reads outside a transaction and nothing else. It does not claim a release without stalls.

Nothing else changes: the order of reads, what is read, authority, frontier checks, publication and ADR
0105. A turn lets other work of this process run between two reads of one caller. That was already so
for every read a peer answers, and reads outside a transaction never had a common snapshot.

## Evidence

Diagnostics on Core v0.4.4 (`dee0bcb7`, unmodified), 2026-12-20, two lab hosts, three Core processes on
one host. Each series had its rule written before its first run. "Control" is the same work without turns, in
the same formation, on a table this process leads.

| Work | Control | With turns every 10 ms |
| --- | --- | --- |
| 6,000 point reads, first series | no timer ran for 3.3 to 4.9 s; leadership lost in 7 of 7 | longest gap 48 to 98 ms; kept in 16 of 16 |
| 6,000 point reads, second series | 3.8 to 4.9 s; lost in 5 of 5 | 43 to 80 ms; kept in 5 of 5; 1.08 to 1.23 times the control's time |
| Reads of a release preparation (three exports) | 5.2 to 7.0 s; lost in 4 of 4 | at most 65 ms; kept in 4 of 4; 1.04 to 1.18 times |
| The guarded install of the Life release | not run | leadership kept and no re-run in 6 of 6; longest gap 322 to 466 ms in five, **1,266 ms in one** |

Both adapters exported the same bundle in the preparation, with 5,838 queries counted for the candidate and
5,839 for the control; the difference of one was not traced.

**The release path failed the rule set for it beforehand**: no stall of 940 ms or more, the shortest that
can cost leadership, in any install. One of six had 1,266 ms. That verdict stands. This decision is
therefore limited to reads, and the next section says what is left.

These runs used the candidate before point 4 was completed (commit `d0e40da`). Its turns were the same.

## Alternatives

- **25 or 50 ms** were as safe and no cheaper.
- **Batched or concurrent reads.** Not needed on this evidence; they would change every traversal.
- **A turn in the traversal** (`src/graph/bundle.js`). It would fix one loop and give the policy a second
  owner.
- **A change in Core.** Any application that embeds Core can meet this, for reads and for transactions, and
  only Core can solve it for both in one place. This rule does not wait for that.

## What is left

- **Transactions can hold back the timers in the same way** (`lagrange-images-7vpp`, for Core). Measured: in
  8 of 8 transactions of 444 statements on one table led by this process, one gap of 0.6 to 0.9 s held at
  least 442 of them. In 32 of 32 transactions with a peer-led table among those they touch, no gap held more
  than 1.4 % of the statements. If leadership is lost there, the retry of ADR 0105 is what remains. A turn
  inside a transaction was neither built nor tested.
- **The 1,266 ms stall is attributed only indirectly.** That install was the only one of the six in which
  this process led all three tables the release batch writes (1,110 statements). It was not profiled, and
  none of the 20 measured transactions of that shape had all three led here. This process led all three in
  2 of the 46 formations started; that counts a sample and is no rate for real use.
- Every install also had a stall of 322 to 466 ms. Its cause is not known.
- Several physical hosts, an installed package, and Core under other load were not tested.
- It is not a fix for `lagrange-images-g4e6`. Two of its three failures ran with a stall probe, which saw no
  stall; the third had none.
