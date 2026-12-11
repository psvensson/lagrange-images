# ADR 0112: Inspecting an execution requires execute authority, and every restart record it reads is demanded

Status: implemented
Proven by: test/debug-inspect-authority.test.js, test/polyglot-debug-inspect.test.js, test/activation-cancellation-resumption.test.js

## Finding

Bead `lagrange-images-mkea`. Before this decision, `authorizedInspectExecutionCondition` in
`src/execution/debug-inspect.js`:

1. demanded `object/read` on the activation's Block and on `restartBindingRef`;
2. entered the executor with the caller's activation and returned its value. The execution
   authority defaulted to `null`;
3. after a condition, read the binding, then the cell it holds, the pair, the name object and the
   handler target, with no demand on any record after the binding, and returned the names and
   Block refs it found;
4. returned every stack frame of the run, including a receiver that was an immediate Value.

So a principal holding only `object/read` on a Block ran it. The Block wrote an object the
principal held nothing on, and the principal got the written slot's content back as the value.
A principal holding `object/read` on a binding received a name stored in a record it held nothing
on.

The rules this breaks: read authority never becomes execution or mutation authority; every record
that is read needs its own demand first; a reference confers identity, not permission.

### Red witnesses

`test/debug-inspect-authority.test.js` as first committed (`7a79967`), run against the unchanged
seam (lab, receipt `2026-12-11T15-54-24-526Z`, 6 tests, 4 failed):

```text
not ok  (a) object/read on a Block is not authority to run it: the seam refuses before the executor is entered
not ok  (a) minimum: a caller holding only object/read on a Block does not write an object it holds nothing on
not ok  (c) every object the seam reads while listing restarts is preceded by its own object/read demand
not ok  (b) the stack report names no Block, code, receiver or Behavior the caller was not asked object/read for
```

The fourth witness asserted more than decision 5 below adopts. It was replaced by the two `(b)`
tests that state decision 5.

## Decision

### 1. Starting a Block is its own permission

```text
BLOCK_EXECUTE_OPERATION   'block/execute'
resource                  objectResource(imageId, <entry Block object id>)
```

The grant names exactly one Block. The executor checks that the activation's code and environment
are that Block's, so the grant cannot be used to start other code.

The vocabulary lives with the condition runtime and introspection owner, in
`src/execution/debug-inspect.js`, the way `project-test/execute` lives with the Project
conventions owner (ADR 0104 decision 2). It is not a general "send" or "execute" capability and it
is not in `src/authority/`. Image-native code never checks it. A host that withheld `block/execute`
has stopped this seam from starting that Block. It has not stopped sends.

### 2. Admission comes before the executor

1. Validate caller input: `require`, the executor, the activation, `restartBindingRef` and the
   execution authority. This reads nothing and demands nothing.
2. `object/read` on the entry Block and on `restartBindingRef`, each distinct object once, in
   canonical `(imageId, objectId)` order, through `requireObjectsInCanonicalOrder`.
3. `block/execute` on the entry Block.
4. Enter the executor.

A denial in step 2 or 3 is an `AuthorityError`. Nothing has been read and nothing runs.

### 3. The execution authority is required

ADR 0104 decision 4 applies unchanged. The `authority` argument is the authority the run carries.
It must be an issued `AuthorityContext`. A context with no grants is a legitimate, explicit choice
for image-native code. Absent, `undefined`, `null`, or any other value, the seam refuses with an
`AuthorityError` whose `operation` and `resource` are null, before any demand. The seam never
substitutes the caller's authority or a trusted default. It takes the caller's `require` function
and not the caller's context, so it has no caller context to forward.

### 4. Every record read to list restarts is demanded first, in rounds

Restarts are listed only when the run signalled a condition. The seam then reads:

| round | records | named by |
| --- | --- | --- |
| 1 | the restart binding | the caller |
| 2 | the cell | the binding's value |
| 3 | the pair | the cell |
| 4 | the name object, when the name is a ref, and the handler target | the pair |
| then | the next cell, and so on | the previous cell |

Each round is demanded with `object/read`, each distinct object once, in canonical order, before
any record of the round is read (the ADR 0104 and ADR 0106 rule). The handler target is read as a
Block and, when it is not one, as an object. That is one record and one demand. A Block ref found
inside a wrapper object is returned and not read.

The binding is demanded twice: at admission, so that a caller without it is refused before any
effect, and again immediately before it is read.

**What "before output" means here.** The chain cannot be demanded at admission. Which records form
it is known only by reading them, and the run decides what the binding holds: it can rebind it or
rewrite a cell. A chain demanded before the run would not be the chain that is read after it. So
the chain is demanded after the run. A denial there is an `AuthorityError` for the whole call. No
value, no stack report and no part of the restart list is returned, and the refused record is
never read. The run's effects stand. The authority for those effects is `block/execute`, and it
was established before the run.

A refusal names the denied resource. The caller holds `object/read` on the record that named it.
The refusal says nothing about whether the denied record exists or what it holds.

### 5. A frame's refs are identities; an immediate receiver is not returned

The frames come from the condition runtime's in-memory snapshot of the run. The seam reads no
Image record to report them, so there is no read for a demand to precede.

- A frame's Block, code, defining Behavior and a receiver that is a ref are returned as refs. A
  ref is an identity. Holding it permits nothing: reading the record still needs `object/read`.
- A receiver that is an immediate Value is object state the run computed, for example the content
  of a slot of an object the caller holds nothing on. The authorized seam reports it as `null`.

The trusted `captureActivationStackReport` and `captureConditionAndStackReport` are unchanged and
still report every receiver.

### 6. One implementation

The trusted helpers and the authorized seam share one restart walk and one frame report.
`listAvailableRestarts` and `captureConditionAndStackReport` take a `demandRead` function, called
with each round before it is read. `captureActivationStackReport` and
`captureConditionAndStackReport` take `receiverIdentityOnly`. Both default to the trusted
behaviour: no demand, every receiver.

## What a caller must grant

```text
object/read     the entry Block
object/read     restartBindingRef, when one is passed
block/execute   the entry Block
object/read     each record of the restart chain, when the run signalled a condition:
                each cell, each pair, each name object, each handler target
```

And always an execution authority: an issued context holding exactly the host capabilities the
code needs. For image-native code that is a context with no grants.

## What this establishes, and what it does not

Established, each by a witness in `test/debug-inspect-authority.test.js`:

- `object/read` on a Block does not run it. One missing admission grant runs nothing.
- An execute grant on one Block does not admit another.
- An absent or forged execution authority refuses the run before any demand.
- Every record the seam reads is demanded before it is read. Without any one of them the call
  returns nothing and that record is not read.
- An immediate receiver Value is not returned.

Not established:

- **The grant names the Block, not the activation.** The caller chooses the receiver and the
  arguments. A Block that sends to its argument acts on whatever object the caller names, with no
  grant on that object (ADR 0046 decision 10, ADR 0048 decision 10). This is admission control,
  not a sandbox (ADR 0104 decision 8).
- The Block's code can be reached by sends that are late-bound. Whoever may replace a method
  changes what an execute grant runs (ADR 0104, honest limits).
- The value the run answers is returned. An execute grant permits that, as in ADR 0104.
- A denial on a restart record comes after the run. It withholds the output. It does not undo
  the run's effects.
- Admission is not re-checked during the run. A caller grant revoked after admission does not
  stop the run.
- The stack report still returns facts the run produced about code the caller holds nothing on:
  each frame's selector, language, representation, execution lane, counts, suspension metadata
  and the frame metadata copied from the Block record. The condition report still returns the
  condition, its description, the handler scopes, the occurrences and the restarts the condition
  runtime registered. None of these is read from the Image by the seam. Whether any of them must
  be withheld is not decided here.
- An immediate receiver and an absent receiver are both reported as `null`. The report does not
  say which.
- `invokeCapturedRestart` is a trusted helper. It demands nothing. There is no authorized seam
  for invoking a restart.
- The seam has no caller in `src/`. It is exported only. No host composes it yet.

## Falsification

Each mutation of `src/execution/debug-inspect.js` was applied alone, run on the lab against
`test/debug-inspect-authority.test.js`, and reverted. Each turned a specific witness red:

| mutation | witness that failed |
| --- | --- |
| no `block/execute` demand | `object/read` on a Block is not authority to run it; minimum; admits the run (exact order); names one Block; the stack report reads no record (exact order); every grant (exact order) |
| `block/execute` demanded after the run | `object/read` on a Block is not authority to run it; minimum; admits the run (exact order); names one Block; the stack report reads no record (exact order); every grant (exact order) |
| execution authority not validated | an absent, null or forged execution authority refuses the run |
| no `object/read` demand at admission | control: no grant on the Block; names one Block; refused before the run without the binding; the three exact orders |
| the binding not demanded at admission | refused before the run without the binding; every grant (exact order) |
| the binding not demanded again before its read | every grant (exact order) |
| the cell not demanded | every object the seam reads is preceded by its demand; every grant (exact order); refused whole without `chain/cell`, `chain/pair`, `chain/name` and `restart-target` (each asserts that no read lacks a demand) |
| the pair not demanded | every grant (exact order); refused whole without `chain/pair`, `chain/name` and `restart-target` |
| the name and target round not demanded | every grant (exact order); refused whole without `chain/name`; refused whole without `restart-target` |
| the round omits the handler target | every grant (exact order); refused whole without `restart-target` |
| the round omits the name object | every grant (exact order); refused whole without `chain/name` |
| the name read before the target is demanded | every grant (exact order) |
| immediate receivers returned | a frame receiver that is an immediate Value is not returned |
