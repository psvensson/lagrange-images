# ADR 0117: A collection of an Image with records on peers is decided at home, behind a write fence on each peer

Status: proposed (first draft, not reviewed)

This is a design and a proposal. It changes no source code. It answers decision D3 of proposed
ADR 0116, which the owner settled on 2026-12-25: collection of an Image with peer topology is
designed now, with no fallback to `sweepRecords`. Bead `lagrange-images-q5m4`. The one defect found
on the way is bead `lagrange-images-ftav`.

## Finding

From step S1 of ADR 0116 a collection removes through one publication at the frontier its plan
read. That publication refuses an Image whose service has peers, before any effect, because the
home frontier does not see a write on a peer and no transaction spans two backends (ADR 0109,
Decision 4). So an Image with records on peers cannot be collected at all.

Before S1, and on main today, such a collection runs through `sweepRecords` with no check that
its plan still holds.

## Evidence

Run on lab worker adams-gamla as one-off commands through Harnessd, on the mock and on the
Lagrange adapter over SQLite, two backends in one process
(`test/image-collection-peer-topology-counterexamples.test.js`, on this branch only).

| Case | On main `5aa54f0` | On the S1 branch `1557e30` |
|---|---|---|
| **H1.** A service on the home backend with no peers registered collects an Image in which object `u`, of Shape `s2`, lives on a peer. `s2` must survive. | red: answers ok and sweeps `s2` | red: the same |
| **H2, premise.** A write to `u` on the peer does not move the home frontier. | green | green |
| **H3, control of S1.** With peers registered, a collection with something to remove is refused and changes nothing. | red: answers ok | green |

H1 is a defect today, on both revisions, and it loses data: `u` is still read through the peer
and names a swept Shape. The cause is read from the code. `listRecords` resolves a forwarding
record through `getRecord` and drops it when that returns nothing
(`src/image/graph-image-service.js`, `listRecords`). With no peer registered the locator answers
home, so the plan has no `u`. ADR 0109 already notes that such an Image "is not recognized as
such".

H3 on main is the unguarded path the owner ruled out.

## What the code does today

Read from the code on `1557e30`. Only H1 to H3 were run.

1. **Every id has an entry at home.** A new record is always written at home: the locator
   answers the home Image for an id it has not seen (`src/graph/locator.js`, `locate`). The home
   entry is the live record, a forwarding record `{kind: 'relocated', node, ...}`, or a tombstone
   `{kind: 'swept'}`. Shapes never move (`src/graph/placement.js`, `RELOCATABLE_RECORD_KINDS`).
2. **A write to a record on a peer is one transaction on that peer.** It appends to the peer's own
   `history(imageId)` stream (`RemoteRecordResolver.writeRecordAt`). Five single-record puts reach
   it: `putShape`, `putObject`, `putCodeArtifact`, `putLexicalEnvironment`, `putBlock`. Every other
   write of the service goes to the home backend.
3. **The frontier is the head of the home stream only** (`frontier`).
4. **A relocation is two or more transactions on different backends**
   (`PlacementPolicy.#relocateRecordInternal`):
   - the copy on the target, with an event on the target's stream;
   - the forwarding record on the source, with an event on the source's stream;
   - a rewrite of the forwarding record on every other node, with no event. When the record hops
     from one peer to another, the home entry changes and the home frontier does not move.

   A failure between the first two leaves the record live on two nodes. Running the relocation
   again refuses ("already resident"). The repair is `reconcileInterruptedRelocations`, which
   nothing in `src/` calls. ADR 0092 says a relocation "atomically replaces" the source copy; the
   code does not.
5. **A home tombstone is not final.** After one, the locator looks for a live copy on each peer
   and answers it (`locate`, the loop over peers). A relocation also accepts a tombstone as its
   target and writes a live record over it.
6. **`sweepRecords` reads and writes home only.** A victim whose home entry is a forwarding
   record fails the whole batch with "record not found for sweep". Nothing removes a copy on a
   peer.
7. **A pinned frontier replays the home history only**, and a relocation event there drops the
   id (`src/graph/diff.js`). The state of a record at an earlier frontier cannot be rebuilt once
   it has lived on a peer.
8. **Nothing in `src/` registers a peer or starts a collection by itself.** Peers exist when a
   caller passes them or builds a `PlacementPolicy`. The real Lagrange lane has no case with
   Images peers.
9. **The backend contract** has `streamHead`, and the optional `appendAtRevision` on a
   transaction, which the mock and `LagrangeBackend` implement. It has no transaction over two
   backends.

## Why one frontier for each node is not enough

Take the simplest design: the plan reads a frontier on every node, and removes on each node at
that node's frontier.

- The plan finds `x`, on node A, unreachable.
- A writer on node B checks that `x` is live, by a read of node A, and commits on B a record that
  names `x`.
- The collection removes `x` on A at A's frontier, which did not move.

Both are told ok and the record on B names a swept record. Comparing B's frontier before and
after the removal does not help, because the writer can commit between the comparison and the
removal. Marking the victims first and comparing every frontier afterwards fails the same way: a
writer that read `x` before the mark can commit after the last comparison.

A check that reads one node and a commit on another are not ordered by any single frontier. So
either every such writer takes a step on the node that decides, or the nodes that do not decide
stop writing while a collection decides. This proposal takes the second.

## Decision (proposed)

1. **Home decides whether an id is live.** A removal is one publication on the home backend, at
   the home frontier the plan read. It replaces each victim's home entry, a live record or a
   forwarding record, with a tombstone, each at the version the plan read for that entry. Every
   removal therefore moves the home frontier, wherever the record lived.
   - Here the stated version does work the frontier cannot: a peer-to-peer hop rewrites a home
     entry without moving the frontier (point 4 above).
2. **A home tombstone is final on every node.** The locator answers "no record" for it and does
   not look on peers. A relocation refuses an id whose home entry is a tombstone, as source and
   as target. A copy left on a peer is storage to reclaim, not a record.
3. **While a collection decides, each peer is fenced.** A fence is a record on the peer's backend
   for one Image. It names the collection and stands until it is lifted. Placing it and lifting
   it each append to the peer's `history(imageId)`.
   - While it stands, no transaction on that node writes the Image's records: no put that
     reaches the peer, and no side of a relocation.
   - A refused writer gets a typed refusal that names the Image, the collection and when the
     fence was placed.
4. **A write on a peer notices the fence through the peer's frontier, not through a read inside
   its transaction.** The writer reads the peer's frontier, then reads the fence, and commits at
   that frontier with `appendAtRevision`.
   - A fence placed after the frontier was read moves it, so the commit is refused.
   - A fence placed before it is seen by the read.
   - This follows ADR 0116: read validation on Core is not established, so a check inside the
     transaction would rest on an unproven property.
   - A backend without `appendAtRevision` cannot hold records of an Image that is collected.
5. **The order of a collection.**
   1. Refuse an Image the service cannot read whole (Decision 7).
   2. Place a fence on every peer registered on the service's locator. A fence already standing
      refuses the collection.
   3. Read the home frontier F. Read the root, the home entries, every forwarding record's live
      record on its fenced peer, and each fenced peer's own records. Read F again; a moved head
      is refused as stale, as in S1.
   4. Publish the removals at home at F (Decision 1).
   5. Lift the fences. This happens whether the publication committed or was refused.
6. **A fence left standing is released through home.** Whoever releases it first appends a
   release event that names the collection to the home history, and then lifts the fence.
   - The event moves the home frontier. A collector that is slow and not dead is then refused as
     stale when it publishes, so a released fence can never be followed by that collection's
     removal.
   - A collector that cannot tell whether its publication committed releases the same way.
   - Releasing is an explicit operation. Images runs no timer and judges no deadline; how long to
     wait for a collector is the caller's policy.
7. **A plan refuses what it cannot read whole**, before any effect:
   - a forwarding record that does not resolve to a live record (this alone repairs H1);
   - a forwarding record that names a node the service has no peer for;
   - a record that is live on two nodes, or live on a peer with no forwarding record at home.
8. **A fence can interrupt a relocation, so a relocation must be finishable.** With Decision 3 a
   fence placed between a relocation's transactions refuses the second. The record then stays
   where the locator finds it, the source, and the target holds an extra copy. Running the same
   relocation again must finish it. Today that is refused (point 4 above), and only a crash
   could cause it.
   - The rewrite of a forwarding record on a third node appends to that node's history, so every
     change of a home entry moves the home frontier.
9. **Pinned frontiers are refused when the Image has ever had a record on a peer.** The plan
   refuses when it meets a forwarding record, or a relocation event at or before a pinned
   frontier. The earlier state cannot be rebuilt (point 7 above), and a guess would sweep what a
   pin protects.
10. **Copies left on peers are reclaimed afterwards.** A copy on a peer whose home entry is a
    tombstone is replaced by a tombstone on that peer, at its version. It is derived from state,
    can run again, and is not needed for safety (Decision 2).

## Owners

| Concern | Owner |
|---|---|
| The plan, and the arrow from plan to removal, with or without peers | the collector, `src/graph/reachability.js` |
| The conditional mutation at home and what it refuses | `GraphImageService`, through one publication for a collection's removals |
| The fence: its record, placing, lifting, the release through home, and the one check a write on a fenced node makes | one new owner, a module beside the locator, to be entered in `docs/ownership.md` before any code |
| Where a record lives, and finishing an interrupted relocation | `PlacementPolicy` |
| What a home tombstone means to a lookup | `ObjectLocator` |

`RemoteRecordResolver.writeRecordAt` and `PlacementPolicy` both write on a peer. They call the
fence owner's check; neither decides it.

## Why this holds

| Who acts between the plan and the removal | What stops a dangling reference |
|---|---|
| A writer at home that commits before the removal | The home frontier moved; the removal is refused as stale (S1). |
| A writer at home whose check read a victim, and that commits after the removal | The removal moved the home frontier. The writer is refused once writes commit at the frontier their checks read (ADR 0116, S3 to S5). Until then this side is as open as it is for a local Image. |
| A writer on a peer, begun before or after the fence | Refused by the fence (Decisions 3 and 4). |
| A relocation toward or away from a fenced peer | Refused there (Decision 3), and finishable later (Decision 8). |
| A relocation from home | Its event moves the home frontier; the removal is refused as stale. |
| A second collection | Refused by the fence already standing. |
| Someone releasing the fence | The release event moves the home frontier first (Decision 6). |

This proposal is no stronger at home than ADR 0116 is. It depends on S3 to S5 for the second row,
and on the removal rule (R) for a removal that a caller asks for by hand.

## Costs

- **Writes to the Image's records on a peer are refused for as long as a collection runs**: the
  time to read the whole Image over every node, plus one commit at home.
- **Writes to one Image's records on one peer serialize**, because each commits at that peer's
  frontier. They are refused more often, as writes at home are under ADR 0116.
- **A collector that dies leaves its peers fenced** until someone releases them.
- A collection reads every record on every node. Under steady writes at home it is refused as
  stale, as a local one is.
- A relocation onto a swept id is no longer possible (Decision 2).

## Steps

Each step is reviewed on its own and carries its own counterexamples, on the mock and on the
SQLite-backed adapter, with one mutation for each guard.

| Step | What | Counterexample |
|---|---|---|
| G0 | A plan refuses what it cannot read whole (Decision 7) | H1, red today |
| G1 | A home tombstone is final (Decision 2) | a live copy behind a home tombstone is answered; a relocation revives it |
| G2 | The fence owner; writes on a peer commit at the peer's frontier (Decisions 3, 4) | a put on a fenced peer, begun before and after the fence, commits |
| G3 | A relocation refused between its transactions is finished by running it again; a rewritten home entry moves the home frontier (Decision 8) | a relocation interrupted after its first transaction cannot be run again |
| G4 | The publication for a collection's removals, over live and forwarding home entries (Decision 1) | a victim that lives on a peer fails the batch |
| G5 | The collection with peers, and the release (Decisions 5, 6) | the interleavings in the table above; a collector released and then publishing |
| G6 | Pinned frontiers refused (Decision 9) | a pin over a record that has lived on a peer |
| G7 | Reclaiming copies on peers (Decision 10) | a copy survives on the peer after its home tombstone |

G0 stands alone and repairs a defect that exists today. G1 to G3 do not depend on ADR 0116. G4
and G5 build on S1.

## Decisions still open

- **Whether G0 goes first, as its own small change.** It repairs data loss on main and needs none
  of the rest. Recommended: yes.
- **Pinned frontiers with peers** (Decision 9): refuse, or keep everything a record that ever
  moved could reach. Recommended: refuse.
- **Who may release a fence** (Decision 6): any caller that may collect the Image, or a narrower
  authority.
- **A relocation onto a swept id** (Decision 2): whether any caller relies on it today. None was
  found in `src/`, and no existing test both sweeps and relocates.
- **The name and stored form of the fence**, and whether its refusal is a new error class.

## Falsification

The design is wrong if, on two backends:

- a collection and a writer on any node are both told ok and a live record names a swept one;
- a fence is released and that collection's removal then commits;
- a record that the locator finds is removed without the home frontier moving;
- a relocation interrupted by a fence cannot be finished, or leaves the record unreadable.

## What this does not establish

- **Nothing here ran on a Lagrange cluster.** Every proof named is two backends in one process.
  ADR 0100 already says such proofs are not proof of cluster execution, and the real lane has no
  case with Images peers. A proof there is separate work with its own decision.
- **Core's behaviour under true overlap** on a peer's stream is as bounded as in ADR 0116.
- **Whether any deployment holds an Image with records on peers** is not known from the code.
- Authority: who may collect, fence or release is not designed here.
- References into other Images are not covered, as in ADR 0116.

## Alternatives considered

1. **Remove on each node at that node's frontier.** Rejected by the interleaving above. Revisit
   when a transaction can span two backends.
2. **Mark the victims on every node, then compare every frontier, then remove.** Rejected: a
   writer that read before the mark can commit after the last comparison.
3. **Fall back to `sweepRecords` when peers exist.** Ruled out by the owner; it is H3 on main.
4. **A read of the fence inside the writer's transaction.** Rejected: it rests on read
   validation, which is not established for Core (ADR 0116, alternative 1).
5. **A list on each node of the references that point into it from other nodes.** Every writer on
   every node would maintain it in step with its own write, across backends with no common
   transaction. ADR 0060 called durable distributed reachability "a subsystem, not a fix".
   Revisit when a collection must run without refusing writes on peers.
6. **Bring every record home, then collect locally.** Rejected: a relocation is not atomic, and
   it undoes placement for the length of every collection.
7. **Keep refusing.** That is S1 today, and the owner decided against leaving it there.
8. **A lease that expires by the clock.** Rejected: Images runs no scheduler, and a clock on one
   node cannot stop a slow collector on another. The release through home can.
9. **A lock at home as well.** Not needed: the home frontier already orders home writers
   (ADR 0116, Decision 1). The fence adds no second token at home; on a peer it is an entry in
   that peer's own history.
