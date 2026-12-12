# ADR 0112: Inspecting an execution requires execute authority, and its report returns only what was authorized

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
4. returned every stack frame of the run: the refs of its Block, code, receiver and defining
   Behavior, its selector, language, representation and metadata, a receiver that was an immediate
   Value, and the condition's description.

So a principal holding only `object/read` on a Block ran it. The Block wrote an object the
principal held nothing on, and the principal got the written slot's content back as the value.
A principal holding `object/read` on a binding received a name stored in a record it held nothing
on. Either principal received the identities of every object the run touched, and content the
executor had copied from their records.

The rules this breaks: read authority never becomes execution or mutation authority; every record
that is read needs its own demand first; a reference confers identity, not permission; authorized
material must be the exact material consumed.

### Red witnesses

`test/debug-inspect-authority.test.js` as first committed (`7a79967`), run against the unchanged
seam (lab, receipt `2026-12-11T15-54-24-526Z`, 6 tests, 4 failed):

```text
not ok  (a) object/read on a Block is not authority to run it: the seam refuses before the executor is entered
not ok  (a) minimum: a caller holding only object/read on a Block does not write an object it holds nothing on
not ok  (c) every object the seam reads while listing restarts is preceded by its own object/read demand
not ok  (b) the stack report names no Block, code, receiver or Behavior the caller was not asked object/read for
```

The fourth witness is kept in a stronger form. The `(b)` tests now state decision 5 over the
whole report: its fields, its identities and its text.

## Decision

Decisions 1, 3, 5, 7, 8 and 9 are the owner's, recorded on the Bead on 2026-12-11.

### 1. Starting a Block is its own permission

```text
BLOCK_EXECUTE_OPERATION   'block/execute'
resource                  objectResource(imageId, <entry Block object id>)
```

The grant names exactly one Block: the Block of the admitted activation, which is the Block the
executor runs (decision 7). The executor checks that the activation's code and environment are
that Block's, so the grant cannot be used to start other code.

The vocabulary lives with the condition runtime and introspection owner, in
`src/execution/debug-inspect.js`, the way `project-test/execute` lives with the Project
conventions owner (ADR 0104 decision 2). It is not a general "send" or "execute" capability and it
is not in `src/authority/`. Image-native code never checks it. A host that withheld `block/execute`
has stopped this seam from starting that Block. It has not stopped sends.

### 2. Admission comes before the executor

1. Validate caller input: `require`, the executor, the activation (decision 7),
   `restartBindingRef` and the execution authority. This reads nothing and demands nothing.
2. `object/read` on the entry Block and on `restartBindingRef`, each distinct object once, in
   canonical `(imageId, objectId)` order, through `requireObjectsInCanonicalOrder`.
3. `block/execute` on the entry Block.
4. Enter the executor, once.

A denial in step 2 or 3 is a plain `AuthorityError`. The seam has read nothing and nothing runs.
What was read to build the activation, before the seam was called, is under "Not established".

### 3. The execution authority is required and explicit

ADR 0104 decision 4 applies unchanged. The `authority` argument is the authority the run carries.
It is required and must be an `AuthorityContext`. A context with no grants is a legitimate,
explicit choice for image-native code. Absent, `undefined`, `null`, or any object that is not an
`AuthorityContext`: the seam refuses with an `AuthorityError` whose `operation` and `resource` are
null, before any demand.

The seam checks only that the value is an `AuthorityContext`. Whether it was issued by the
runtime's authority service, and whether it is revoked, is checked by the authority owner at each
use, as in ADR 0104.

The seam passes exactly that context to the executor. It is never inherited from the caller, from
a read or write grant or from an installation permission, and there is no trusted default. The
seam takes the caller's `require` function and not the caller's context, so it has no caller
context to forward.

### 4. Every record read to list restarts is demanded first, in rounds

Restarts are listed only when the run signalled a condition. The seam then reads:

| round | records | named by |
| --- | --- | --- |
| 1 | the restart binding | the caller |
| 2 | the cell | the binding's value |
| 3 | the pair | the cell |
| 4 | the name object, when the name is a ref, and the handler target | the pair |
| then | the next cell, its pair, and that pair's round, and so on | the previous cell |

Each round is demanded with `object/read`, each distinct `(imageId, objectId)` once, in canonical
order, before any record of the round is read (the ADR 0104 and ADR 0106 rule). A cell can live in
another Image; the demand names that Image. The handler target is read as a Block and, when it is
not one, as an object. That is one record and one demand. A Block ref found inside such a wrapper
object is returned and not read.

The binding is demanded twice: at admission, so that a caller without it is refused before any
effect, and again immediately before it is read.

**What "before output" means here.** The chain cannot be demanded at admission. Which records form
it is known only by reading them, and the run decides what the binding holds: it can rebind it or
rewrite a cell. A chain demanded before the run would not be the chain that is read after it. So
the chain is demanded after the run. A denial there refuses the whole call (decision 8). No value,
no stack report and no part of the restart list is returned, and the refused record is never read.
The run's effects stand. The authority for those effects is `block/execute`, and it was
established before the run.

A refusal names the denied resource. The caller holds `object/read` on the record that named it.
The refusal says nothing about whether the denied record exists or what it holds.

### 5. The report is an allowlist

The owner did not approve returning refs the caller did not already hold authority on: an object
identity can itself disclose confidential application structure. So the authorized report is not
the trusted report with some fields removed. It is built field by field, and a field that is not
listed here is not returned. The lists are the code's (`authorizedFrame`, `authorizedStackReport`,
`authorizedConditionReport`, `authorizedRestart` and the vocabularies beside them).

The frames come from the condition runtime's in-memory snapshot of the run. The seam itself reads
no Image record to report them. The executor did: while it ran, it read each frame's Block record
and code artifact, and the snapshot holds what it copied from them. That is why content is
withheld although the seam read nothing.

Three kinds of field are returned.

**Structure.** Positions, flags and counts the condition runtime produced for this one run:
`frameId`, `depth`, `ownsFrame`, `argumentCount`, `suspensionCount`, `resumedCount`, `scopeId`,
`occurrenceId`, `restartId`, `handlerScopeId`, `active`, `handled`, and the report totals
`depth`, `suspendedFrameCount` and `totalSuspensions`. The ids are counters of the condition
runtime the seam creates for the call, so they start again in every call. They are not derived
from a persistent id.

**Closed vocabulary.** The value, or `null` when the run produced anything else:

| field | values |
| --- | --- |
| `status` | `completed`, `cancelled`, `unhandled-condition` |
| `errorName` | `null`, `ActivationCancelledError`, `UnhandledConditionError`, fixed by `status` |
| `description` | `null`, `activation cancelled`, `unhandled condition`, fixed by `status` |
| `schema` | `lagrange-authorized-activation-stack-report/v1`, `lagrange-authorized-condition-inspection-report/v1` |
| frame `executionLane` | `neutral`, `wasm` |
| frame and resumption `wasmState` | `running`, `suspended`, `completed`, `retired` |
| resumption `event` | `suspend`, `resume`, `retire` |
| scope `kind` | `handler`, `protection` |
| restart `source` | `image-alist`, `condition-runtime` |

**Identity.** A frame's `block`, `code`, `receiver` and `definingBehavior`, a resumption's `block`
and `code`, a scope's `conditionClass` and `block`, the `condition` of the report and of an
occurrence, and the `block` of a restart the condition runtime registered:

- a ref the caller was asked `object/read` for in this call, and was allowed, is returned as
  itself: the entry Block, the restart binding, and each restart record demanded after the run;
- any other ref is returned as an opaque token `{opaqueId: n}`. Within one result the same object
  has the same token and different objects have different tokens, so the stack stays readable.
  `n` counts from 1 in order of first appearance. It is not derived from the object's id;
- a value that is not a ref, such as an immediate receiver, is `null`.

Also returned:

- `value`: what the run answered, when it completed. An execute grant permits that, as in
  ADR 0104.
- a restart read from the Image: its `name` and `block`. Both are content of records the caller
  was asked `object/read` for (decision 4).
- `invocations`: the caller's own argument, unchanged.

**What is returned for the condition:** whether it was handled, the id of the scope that handled
it, and its identity under the rule above. Not its class, not its description, not its state.

**Withheld.** Each is content of a record, or text code chose, that no demand preceded: a frame's
`selector`, `languageId`, `representation`, `metadata` and `lastSuspension`; the `languages` list;
a resumption's `selector` and `suspension` detail; the condition's description; the name and
message of the error the run raised; the reason of a cancellation; which kind of unwind
protection a scope is; and the `name` and `description` of a restart the condition runtime
registered.

This holds on every path that returns a report: a clean completed run, a completed run that
handled a condition, an unhandled condition and a cancellation.

### 6. One implementation

The trusted helpers and the authorized seam share one restart walk and one frame report.
`listAvailableRestarts` and `captureConditionAndStackReport` take a `demandRead` function, called
with each round before it is read; without one they demand nothing. The seam builds the trusted
report through those helpers and then copies the allowlisted fields out of it.

The trusted `captureActivationStackReport`, `captureConditionAndStackReport` and
`listAvailableRestarts` return what they returned before.

### 7. The request is validated once, and the Block demanded is the Block that runs

The executor reads the activation again after admission. The seam has to hand it the caller's
activation object itself: the dispatch frame of a method activation is recorded against that
object (ADR 0050 decision 5b), so a copy would run without it.

So the seam does not copy. It requires exactly what `prepareActivation` and `sendMessage` build:

- a frozen object with exactly the seven properties `kind`, `block`, `code`, `environment`,
  `receiver`, `arguments` and `dispatch`, each an own data property;
- `kind`, `block`, `receiver`, `arguments` and `dispatch` immutable data all the way down: frozen
  plain objects and arrays whose own properties are data properties.

Such a property answers the same on every read. The seam reads the Block ref once and demands on
what it read, and the executor reads the same ref. A request that is not in this form is refused
with a `TypeError` before any demand: an accessor-backed object, an object that is not frozen, a
Block ref or an arguments array that is not frozen, a different set of properties.

The invocation service does not freeze `code` and `environment`. They are the Block record's own
refs. The executor compares them with the Block record before it uses them. See "Not
established".

Only host JavaScript can build a request in another form, so this is not a principal's
escalation. It keeps the authorized material and the consumed material the same.

### 8. A refusal before execution and a refusal to report after it are different errors

- Before the executor is entered, a refused demand is a plain `AuthorityError`. Nothing ran.
- After the run, a refused demand on a restart record is an `ExecutedInspectionRefusedError`. It
  is an `AuthorityError`, so a caller that treats every `AuthorityError` as a denial still does.
  Its `executed` is `true`, its `operation` and `resource` are those of the denied demand, and
  its message is fixed text. It carries nothing else about the run or the record.

`executed: true` means the activation ran and its effects stand. Calling again runs it again.
A caller must not treat this error as "nothing happened", and replay is not thereby safe.

### 9. Execute-and-capture is not passive inspection

This seam runs code and captures what happened. It is not a way to look at an execution that
someone else started, and no authority here implies another:

- `object/read` on a Block, a binding or a restart record does not run anything;
- `block/execute` admits one entry into the executor for the entry Block. The seam enters the
  executor exactly once;
- listing restarts invokes none. The seam never calls `invokeCapturedRestart`, never resumes a
  condition and never re-enters the run. A restart that is listed, whether by its Block ref or by
  a token, is not thereby authorized to run.

`invokeCapturedRestart` and the capture helpers remain trusted-host functions. There is no
authorized seam for invoking a restart or for inspecting a run in progress.

## What a caller must grant

```text
object/read     the entry Block
object/read     restartBindingRef, when one is passed
block/execute   the entry Block
object/read     each record of the restart chain, when the run signalled a condition:
                each cell, each pair, each name object, each handler target
```

And always an execution authority: a context holding exactly the host capabilities the code
needs. For image-native code that is a context with no grants.

## What this establishes, and what it does not

Established, each by a witness in `test/debug-inspect-authority.test.js`:

- `object/read` on a Block does not run it. One missing admission grant runs nothing.
- An execute grant on one Block does not admit another.
- An execution authority that is absent or not an `AuthorityContext` refuses the run before any
  demand. The run carries the supplied context.
- A request that is not the frozen form the invocation service builds is refused before any
  demand.
- Every record the seam reads is demanded before it is read, naming the right Image, on every
  cell of a chain and for a handler target that is a wrapper object. Without any one of them the
  call returns nothing, that record is not read, and the error says the run happened.
- The report holds exactly the allowlisted fields on the clean, handled, unhandled and cancelled
  paths. No id, selector, language, representation, metadata, receiver Value or condition text
  the caller holds no grant on is in it, also for a run that fills every field of the condition
  runtime with such content.

Not established:

- **The grant names the Block, not the activation.** The caller chooses the receiver and the
  arguments. A Block that sends to its argument acts on whatever object the caller names, with no
  grant on that object (ADR 0046 decision 10, ADR 0048 decision 10). This is admission control,
  not a sandbox (ADR 0104 decision 8).
- The Block's code can be reached by sends that are late-bound. Whoever may replace a method
  changes what an execute grant runs (ADR 0104, honest limits).
- **The value the run answers is returned as it is**, also when it is a ref to an object the
  caller holds nothing on. ADR 0104 returns each entry's answer on the same ground. The identity
  rule of decision 5 is not applied to it.
- **An error that escapes the run is rethrown unchanged**, when it is neither a condition nor a
  cancellation: a host failure, a message that is not understood, an `AuthorityError` from a host
  capability the execution authority lacks. Its class and message are not on the allowlist and
  can name selectors, ids and values. An `AuthorityError` among them cannot be told from a
  refusal before execution, and none of them says that the activation ran.
- A denial on a restart record comes after the run. It withholds the output. It does not undo
  the run's effects.
- Admission is not re-checked during the run. A caller grant revoked after admission does not
  stop the run.
- **Building the activation reads before any demand.** The caller prepares the activation
  before it calls the seam. `prepareActivation` reads the Block record, its code artifact and its
  lexical environment with no demand, and fails differently for a Block that does not exist.
  That is trusted preparation, outside this seam: the seam's own reads are the ones decision 4
  covers. A host that offers this seam to a principal must decide who may prepare an activation;
  an admission boundary for preparation is not part of this decision.
- **`code` and `environment` are not immutable in a prepared activation.** The invocation
  service passes the Block record's own ref objects without freezing them. The seam cannot
  require what the service does not build. The executor compares both with the Block record
  before use, which binds them to the admitted Block unless host JavaScript changes those objects
  between that comparison and the use.
- The executor reads the activation's receiver, arguments and dispatch fields from the caller's
  object. They are immutable (decision 7), and the grant does not name them.
- The structure that is returned is itself information: how deep the stack was, which frames
  share an object, which lanes ran, how many scopes and frames the run had entered.
- An immediate receiver and an absent receiver are both reported as `null`. The report does not
  say which.
- No code in `src/` registers a restart on a condition runtime, so `condition-runtime` restarts
  reach this seam only through a caller-supplied executor. The witness uses one.
- `invokeCapturedRestart` is a trusted helper. It demands nothing.
- The seam has no caller in `src/`. It is exported only. No host composes it yet.

## Falsification

Each mutation of `src/execution/debug-inspect.js` was applied alone, run on the lab against
`test/debug-inspect-authority.test.js`, and reverted. Each turned a specific witness red.

| mutation | witnesses that turned red |
| --- | --- |
| the `block/execute` demand removed | 8: (a) object/read on a Block is not authority to run it; (a) block/execute on the entry Block admits the run; (a) block/execute names one Block; (a) the Block demanded is the Block that runs; (a) minimum; (c) with every grant the demands are exact; (c) a two-cell chain across two Images, with a wrapper target; (b) unhandled path |
| the execution-authority check removed | 1: (a) an execution authority that is absent, null or not an AuthorityContext refuses the run before any demand |
| the run given `null` instead of the supplied authority | 1: (a) block/execute on the entry Block admits the run |
| the binding not demanded at admission | 3: (c) with every grant the demands are exact; (c) without object/read on the restart binding the call is refused before the run; (c) a two-cell chain across two Images, with a wrapper target |
| the binding not demanded again before it is read | 2: (c) with every grant the demands are exact; (c) a two-cell chain across two Images, with a wrapper target |
| the cell demanded for the first cell only | 5: (c) a two-cell chain across two Images, with a wrapper target; (c) two-cell chain; (c) two-cell chain; (c) two-cell chain; (c) two-cell chain |
| the name and the handler target demanded one by one, each just before its read | 2: (c) with every grant the demands are exact; (c) a two-cell chain across two Images, with a wrapper target |
| the activation not validated (`activation.block` read directly) | 1: (a) the Block demanded is the Block that runs |
| the Block ref, receiver, arguments and dispatch not required immutable | 1: (a) the Block demanded is the Block that runs |
| the property set of the request not checked | 1: (a) the Block demanded is the Block that runs |
| the prototype of nested request data not checked | 1: (a) the Block demanded is the Block that runs |
| the request not required frozen | 1: (a) the Block demanded is the Block that runs |
| accessor properties accepted in the request | 1: (a) the Block demanded is the Block that runs |
| a refusal after the run rethrown as the plain `AuthorityError` | 8: (c) without object/read on chain/cell the call is refused whole, and chain/cell is not read; (c) without object/read on chain/pair the call is refused whole, and chain/pair is not read; (c) without object/read on chain/name the call is refused whole, and chain/name is not read; (c) without object/read on restart-target the call is refused whole, and restart-target is not read; (c) two-cell chain; (c) two-cell chain; (c) two-cell chain; (c) two-cell chain |
| a refusal before the run raised as `ExecutedInspectionRefusedError` | 1: (c) without object/read on the restart binding the call is refused before the run |
| every ref returned as itself | 6: (b) unhandled path; (b) completed path after a handled condition; (b) cancelled path; (b) frame metadata is Block record content; (b) whatever a run puts into the condition runtime, only allowlisted fields come back; (b) an identity demanded in this call is returned as itself, also when it was demanded after the run |
| a demanded ref also returned as a token | 4: (b) unhandled path; (b) completed path after a handled condition; (b) cancelled path; (b) an identity demanded in this call is returned as itself, also when it was demanded after the run |
| identities demanded after the run not recorded | 1: (b) an identity demanded in this call is returned as itself, also when it was demanded after the run |
| one token for every object | 1: (b) unhandled path |
| a value that is not a ref returned as it is | 4: (b) unhandled path; (b) completed path after a handled condition; (b) cancelled path; (b) whatever a run puts into the condition runtime, only allowlisted fields come back |
| the frame `selector` returned | 6: (b) unhandled path; (b) completed path after a handled condition; (b) cancelled path; (b) frame metadata is Block record content; (b) whatever a run puts into the condition runtime, only allowlisted fields come back; (b) an identity demanded in this call is returned as itself, also when it was demanded after the run |
| the frame `metadata` returned | 6: (b) unhandled path; (b) completed path after a handled condition; (b) cancelled path; (b) frame metadata is Block record content; (b) whatever a run puts into the condition runtime, only allowlisted fields come back; (b) an identity demanded in this call is returned as itself, also when it was demanded after the run |
| `executionLane` returned outside its vocabulary | 1: (b) whatever a run puts into the condition runtime, only allowlisted fields come back |
| the resumption `suspension` detail returned | 1: (b) whatever a run puts into the condition runtime, only allowlisted fields come back |
| the condition `description` returned | 5: (b) unhandled path; (b) completed path after a handled condition; (b) frame metadata is Block record content; (b) whatever a run puts into the condition runtime, only allowlisted fields come back; (b) an identity demanded in this call is returned as itself, also when it was demanded after the run |
| `errorName` taken from the error | 3: (b) unhandled path; (b) frame metadata is Block record content; (b) whatever a run puts into the condition runtime, only allowlisted fields come back |
| `description` taken from the error | 4: (b) unhandled path; (b) cancelled path; (b) frame metadata is Block record content; (b) whatever a run puts into the condition runtime, only allowlisted fields come back |
| the scope `kind` returned as the run named it | 1: (b) whatever a run puts into the condition runtime, only allowlisted fields come back |
| the name of a condition-runtime restart returned | 1: (b) whatever a run puts into the condition runtime, only allowlisted fields come back |
| the Block ref of a condition-runtime restart returned | 1: (b) whatever a run puts into the condition runtime, only allowlisted fields come back |

Two earlier rounds ran against earlier forms of the witness file. The demand code they mutated is
unchanged since, and they were not repeated against the final file. Each was red: the execute
demand moved after the run; the entry Block's `object/read` removed; the cell, the pair, or the
name-and-target round not demanded; the name or the handler target left out of its round; the
pair or that round demanded for the first cell only; a cell demanded in the binding's Image
instead of its own.
