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

Decisions 1, 3, 5, 7, 8, 9 and 10 are the owner's, recorded on the Bead on 2026-12-11 and
2026-12-12.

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

A denial in step 2 or 3 leaves as the caller's `require` raised it: a plain `AuthorityError`. The
seam has read nothing and nothing runs (decision 8, outcome 1). What was read to build the
activation, before the seam was called, is under "Not established".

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
  `n` counts from 1 in order of first appearance, and starts again in every call. It is not
  derived from the object's id;
- a pinned ref is a ref: it names the same object and gets that object's token, or is returned
  as itself, revision included, when the object was demanded;
- in the report, a value that is not a ref, such as an immediate receiver, is `null`.

Also returned:

- `value`: what the run answered, when it completed, under decision 10.
- a restart read from the Image: its `name` and `block`. Both are content of records the caller
  was asked `object/read` for (decision 4).
- `invocations`: the caller's own argument, the identical object. It is not produced by the run
  and carries no Value from it.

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

### 7. Admission is bound to the exact execution material consumed

The executor reads the activation again after admission: it compares the activation's code ref
with the Block record and then reads it again to fetch the code. A frozen host object whose code
ref answered through an accessor passed every check on its shape, answered as the admitted
Block's code for the comparison and as another Block's code for the fetch. The admitted Block's
grants ran other code and wrote an object the caller held nothing on.

The owner's decision: bind admission to the exact execution material consumed, and prefer the
invocation owner's provenance to ever more elaborate structural checks on arbitrary host objects.

So the seam does not inspect the caller's object at all.

- The invocation service (`src/dispatch/invocation-service.js`) is the only producer of an
  activation request. `prepareActivation`, which `invokeBlock`, `sendMessage`, `prepareDispatch`
  and `prepareResolvedDispatch` all go through, builds the request from canonical frozen parts,
  the Block record's code and environment refs included, and records the exact object it returns.
  What it returns is immutable data all the way down.
- It exposes one question, `preparedActivationOf(candidate)`: the service's own request when it
  prepared this exact object, otherwise `null`.
- The seam asks that question once. An object the service did not prepare is malformed caller
  input, refused with a `TypeError` before any demand: a host-built object, a copy that is equal
  in every property, an object with accessors, a `Proxy` over a prepared activation.
- From then on the seam uses only what the service answered. The Block it demands is read from
  that request, and the executor is handed that request. No accessor, Proxy or later change to
  a host object sits between what was admitted and what the executor reads.

**What provenance proves, and what it does not.** It proves that the request was built by the
invocation owner's code and cannot change. It does not prove that the request agrees with what
is stored now. Provenance is recorded for the module, not for one service: a request prepared by
another `InvocationService`, in another runtime, or through a caller-supplied `images` resolver
that answers another Block's record, is admitted too. Agreement with the stored Block record is
the executor's own comparison of the request's code and environment refs with that record. It is
made after the executor is entered and before any code runs. A request that fails it runs
nothing and leaves as outcome 2 of decision 8, which does not say that nothing ran.

The dispatch frame of a method activation is recorded by the same service against the same
object (ADR 0050 decision 5b), so a method activation keeps its frame.

**Every other caller-supplied value is taken once, before any demand.** After that, nothing in
the seam reads the caller's objects again.

| input | how it is taken |
| --- | --- |
| the options object | each property read once, when the call is entered |
| `activation` | asked of the invocation service once; the service's own request is used |
| `restartBindingRef` | copied in one pass into a canonical frozen ref. The copy is what is demanded, at admission and again after the run, and what is read |
| `signal` | `aborted` and `addEventListener` read once. The executor is given a signal of the seam's own that follows the caller's; the seam's listener is removed when the call ends. The abort reason is not carried over |
| `authority` | its class is checked once; the object is handed to the executor, and the authority owner checks it at each use |
| `require` | a host service: taken once and called for each demand. It must be synchronous and refuse by throwing; what it returns is ignored |
| `executor` | a host service: its `execute` and, when no `images` is given, its `images` are read once; `execute` is called once |
| `images` | a host service: called for each read of a demanded record |
| `invocations` | not read. Returned as the identical object |

The binding ref needed this as much as the activation did. A frozen ref whose object id answered
through an accessor named the granted binding for every demand and another binding for the
read: the seam read a record no demand had named, and its content reached the caller.

**Behaviour change for callers.** The `signal`, when given, must be an AbortSignal: an object
with a boolean `aborted` that can be listened to. The seam accepts only an activation that an
`InvocationService` of the same loaded module prepared. A hand-built object that the earlier
forms of this decision admitted, because it had the right frozen shape, is refused. Every
existing caller and test already passed a prepared activation. The seam does not prepare the
activation itself: preparation reads the Block record, the code artifact and the lexical
environment, and for a message send it resolves the method, and none of those reads has a demand
today (see "Not established").

### 8. Three outcomes of a failed call, and what the caller may conclude from each

A failed call tells the caller which of three things happened, and nothing else.

| outcome | what the caller receives | what the caller may conclude |
| --- | --- | --- |
| 1. before execution | the error as it is: a `TypeError`, or the `AuthorityError` the caller's own `require` raised. No `executed`, no `phase` | nothing ran, nothing was read |
| 2. execution entered | `ExecutedInspectionFailedError`, `phase: 'execution-entered'`, `reason: 'run-failed'` | the executor was entered. Whether the activation ran, how far, and what it wrote are not known |
| 3. execution completed | `ExecutedInspectionRefusedError`, `phase: 'execution-completed'`, `reason: 'authority-refused'`, with the `operation` and `resource` of the seam's own demand; or `ExecutedInspectionFailedError`, `phase: 'execution-completed'`, `reason: 'report-failed'` | the run returned: a value, a condition or a cancellation was captured. Its effects stand. No part of the report is returned |

In outcomes 2 and 3 the error also carries `executed: true`. It says only that the executor was
entered. **Calling again is not safe in either: it executes the activation again.** A caller
must not read an `AuthorityError` after execution as "nothing happened":
`ExecutedInspectionRefusedError` is an `AuthorityError`, so that a caller treating every
`AuthorityError` as a denial still does, and its `phase` says the run completed.

The text of each error is fixed. In outcomes 2 and 3 the error never carries the underlying
error, its class, its message, its fields or a `cause`, or anything else derived from the Image.
`operation` and `resource` on a refusal are those of the demand the seam was making, never
fields of what `require` threw. An `AuthorityError` raised inside the run, by a host capability
the execution authority lacks, names the run's demand and not the seam's: it is outcome 2 and
its fields are not reported.

Every place the seam can fail:

| where | what fails | outcome |
| --- | --- | --- |
| input validation | `require` is not a function; no executor; the activation is not one the invocation service prepared (decision 7); `restartBindingRef` is not an unpinned ref, which includes an id that is not well-formed text (ADR 0108); `signal` is not an AbortSignal | 1, `TypeError` |
| input validation | the execution authority is not an `AuthorityContext` | 1, `AuthorityError` with null `operation` and `resource` |
| admission | `require` refuses, by throwing, `object/read` on the entry Block or the binding, or `block/execute`; or throws anything else | 1, as thrown |
| the executor, before any code runs | the request does not agree with the stored Block record (decision 7) | 2 |
| the executor | any error that is not a condition or a cancellation: an `AuthorityError` raised in the run, a message that is not understood, a host or backend failure, a synchronous throw, a thrown value that is not an error | 2 |
| classifying the run's error | reading the error's own fields throws | 2 |
| the binding, demanded again after the run | `require` refuses | 3, `authority-refused` |
| a restart record's demand | `require` refuses | 3, `authority-refused` |
| any demand after the run | `require` throws something that is not an `AuthorityError` | 3, `report-failed` |
| a restart record's read | the read fails, for example the chain names an Image that does not exist | 3, `report-failed` |
| building the report | the captured frames or snapshot cannot be read; the answered value is not a Value (decision 10) | 3, `report-failed` |

`require` must be synchronous. It refuses by throwing, in every row above. The seam, like every
authorized seam, ignores what `require` returns, so a `require` that returns a rejected promise
has allowed the demand. See "Not established".

A condition and a cancellation are not failures of the call. They are reported, with the closed
vocabulary of decision 5.

The trusted helpers are unchanged. `listAvailableRestarts`, `captureConditionAndStackReport` and
`captureActivationStackReport` raise a read failure as it is, and a trusted caller of the
executor receives the run's own error.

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

### 10. The value the run answers follows the identity rule of this seam

The run's answer is one Value. The Value grammar has seven kinds and no composite
(`src/value/kinds.js`): boolean, integer, float64, text, bytes, ref and pinned ref.

- An immediate is returned as it is.
- A ref or pinned ref goes through the identity rule of decision 5, with the same token table as
  the report: itself when the caller was asked `object/read` for that object in this call,
  otherwise the token that object has everywhere else in the result. A grant the caller holds but
  the seam did not demand in this call does not count.
- An answer that is not a Value, such as an array or a record holding Values, is not walked and
  not returned. The call fails as outcome 3, `report-failed`.
- When the run did not complete, `value` is `null`.

This rule is this seam's. **It does not change the execution-result contract of ADR 0104 or of
any other executor.** The Project test runner returns what it returned, and the executor, the
invocation service and the trusted helpers return the raw value.

What a language represents as an object is a ref, whatever the language calls it. In Symmetric
Smalltalk `nil`, a Symbol and a Character are refs to objects of the Image, so this seam, which
imports nothing from `src/language/`, returns a token for them. See "Not established".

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

Established, each by a witness in `test/debug-inspect-authority.test.js`. Every refusal there has
a positive control beside it: the same call with the missing grant runs and writes, or the trusted
helper returns what was withheld.

- `object/read` on a Block does not run it. One missing admission grant runs nothing.
- An execute grant on one Block does not admit another.
- An execution authority that is absent or not an `AuthorityContext` refuses the run before any
  demand. The run carries the supplied context.
- The restart binding ref is copied in one read: an accessor-backed ref and a Proxy that name
  another binding on a later read are read once, and the other binding is neither demanded nor
  read. Every input is read once, before any demand. A signal that is not an AbortSignal is
  refused before execution, and the executor never receives the caller's signal.
- Only an activation the invocation service prepared is admitted. A request with an
  accessor-backed `code` or `environment` ref, a Proxy over a prepared activation and an equal
  copy are refused before any demand, and nothing runs. Given to the executor directly, that
  code ref runs another Block's code.
- Every record the seam reads is demanded before it is read, naming the right Image, on every
  cell of a chain and for a handler target that is a wrapper object. Without any one of them the
  call returns nothing, that record is not read, and the error says the run completed.
- The report holds exactly the allowlisted fields on the clean, handled, unhandled and cancelled
  paths. No id, selector, language, representation, metadata, receiver Value or condition text
  the caller holds no grant on is in it, also for a run that fills every field of the condition
  runtime with such content. Tokens start again in every call.
- The answered value: an immediate unchanged, a fresh object's ref as a token, a ref demanded in
  this call as itself, an object that is in a frame and is answered with one token, a pinned ref
  as a ref, and an answer outside the Value grammar not returned.
- Each row of the table in decision 8, with the fixed text, the fields and nothing else.

Not established:

- **The grant names the Block, not the activation.** The caller chooses the receiver and the
  arguments. A Block that sends to its argument acts on whatever object the caller names, with no
  grant on that object (ADR 0046 decision 10, ADR 0048 decision 10). This is admission control,
  not a sandbox (ADR 0104 decision 8).
- The Block's code can be reached by sends that are late-bound. Whoever may replace a method
  changes what an execute grant runs (ADR 0104, honest limits).
- **`nil` is returned as a token.** The owner's decision lists nil among the immediates to
  preserve. In the Value grammar it is not one: Symmetric Smalltalk's `nil`, Symbols and
  Characters are refs. The seam knows no language and cannot tell them from other objects, so a
  caller cannot tell an answer of `nil` from an answer of another object it was not asked about.
  Open for the owner. One way that keeps the rule: let the caller name refs to be demanded
  `object/read` at admission, which then count as demanded in this call.
- Outcome 2 does not say how far the run got. An executor that fails before it starts the Block
  is reported the same way as a Block that wrote and then failed.
- The seam classifies by the error the executor ends with. Any error that carries a condition
  snapshot is reported as an unhandled condition, whatever its class.
- A denial or failure while reporting comes after the run. It withholds the output. It does not
  undo the run's effects.
- Admission is not re-checked during the run. A caller grant revoked after admission does not
  stop the run. The binding is demanded again after the run, so a revoked binding grant stops
  the report.
- **Building the activation reads before any demand.** The caller prepares the activation
  before it calls the seam. `prepareActivation` reads the Block record, its code artifact and its
  lexical environment with no demand, and fails differently for a Block that does not exist.
  That is trusted preparation, outside this seam: the seam's own reads are the ones decision 4
  covers. A host that offers this seam to a principal must decide who may prepare an activation;
  an admission boundary for preparation is not part of this decision.
- The grant does not name the activation's receiver, arguments or dispatch record. They are
  the invocation service's immutable material (decision 7), built from what the caller asked it
  to prepare.
- **A `require` that returns a rejected promise is treated as allowing.** The shared
  `requireObjectsInCanonicalOrder` and this seam ignore the return value. This holds for every
  authorized seam and is its own Bead, `lagrange-images-kgip`. It is not changed here.
- Provenance does not prove agreement with storage (decision 7). A request the invocation
  owner's code built for another runtime or through a lying resolver is admitted, and refused
  only by the executor's comparison, as outcome 2.
- Provenance is recorded per loaded module. An activation prepared by another copy of the
  module, a bundled runtime for example, is refused.
- The seam calls the caller's `require` and `images`, and the executor uses `authority`, for as
  long as the call runs. They are the host's services, not data, and are not copied.
- The structure that is returned is itself information: how deep the stack was, which frames
  share an object, which lanes ran, how many scopes and frames the run had entered, and whether
  the answer is an object that also appears in a frame.
- An immediate receiver and an absent receiver are both reported as `null`. The report does not
  say which.
- A restart read from the Image is returned with the Block ref its record holds, also when that
  ref was found inside a wrapper object and was not itself demanded: it is content of a demanded
  record.
- No code in `src/` registers a restart on a condition runtime, so `condition-runtime` restarts
  reach this seam only through a caller-supplied executor. The witness uses one. The same holds
  for an answer that is a pinned ref or is outside the Value grammar, and for an
  `AuthorityError` raised in the run: the witness raises the authority service's own refusal
  from a test executor after the real Block ran.
- `invokeCapturedRestart` is a trusted helper. It demands nothing.
- The seam has no caller in `src/`. It is exported only. No host composes it yet.

## Falsification

Each mutation was applied alone, run on the lab against `test/debug-inspect-authority.test.js`,
and reverted. Each turned a specific witness red.

On the final seam, for decisions 7, 8 and 10 and the token table. The second and third are
mutations of `src/dispatch/invocation-service.js`, the others of
`src/execution/debug-inspect.js`. The first three rows ran on the final tree. The rows after them
ran one step earlier, before the request check became the provenance check; the code they mutate
did not change in that step:

| mutation | witnesses that turned red |
| --- | --- |
| the seam uses the caller's object without asking the invocation service | 1: (a) the Block demanded is the Block that runs |
| `preparedActivationOf` answers for any object that looks like a request | 1: (a) the Block demanded is the Block that runs |
| the invocation service records nothing | all 37: every prepared activation is refused |
| an error of the run rethrown as it is | 3: (d) an AuthorityError raised by the run is not a refusal before execution; (d) a message that is not understood leaves as run-failed, without its selector; (d) execution entered |
| the phase set to completed before the run | 3: (d) an AuthorityError raised by the run is not a refusal before execution; (d) a message that is not understood leaves as run-failed, without its selector; (d) execution entered |
| a failure while reporting rethrown as it is | 3: (e) a pinned ref is a ref, and an answer outside the Value grammar is not returned; (d) a restart chain that leads to an Image that does not exist leaves as report-failed, without its name; (d) execution completed |
| the phase never advanced to completed | 3: (e) a pinned ref is a ref, and an answer outside the Value grammar is not returned; (d) a restart chain that leads to an Image that does not exist leaves as report-failed, without its name; (d) execution completed |
| a refused demand after the run not replaced by the seam's own error | 11: (c) every object the seam reads while listing restarts is preceded by its own object/read demand; (c) without object/read on chain/cell the call is refused whole, and chain/cell is not read; (c) without object/read on chain/pair the call is refused whole, and chain/pair is not read; (c) without object/read on chain/name the call is refused whole, and chain/name is not read; (c) without object/read on restart-target the call is refused whole, and restart-target is not read; (c) two-cell chain; (d) what the caller's require throws after the run; (d) execution completed |
| a refused demand before the run raised as `ExecutedInspectionRefusedError` | 1: (c) without object/read on the restart binding the call is refused before the run |
| `operation` and `resource` taken from the error `require` threw | 1: (d) what the caller's require throws after the run |
| any throw from `require` after the run labelled `authority-refused` | 1: (d) what the caller's require throws after the run |
| the answered value returned raw | 3: (e) an immediate answer is returned as it is; a ref answer is itself only when it was demanded in this call; (e) an object that appears in a frame and is then answered has one token in the result; (e) a pinned ref is a ref, and an answer outside the Value grammar is not returned |
| the answered value given its own token table | 1: (e) an object that appears in a frame and is then answered has one token in the result |
| an immediate answer withheld | 12: (a) object/read on a Block is not authority to run it; (a) block/execute on the entry Block admits the run; (a) block/execute names one Block; (a) an execution authority that is absent, null or not an AuthorityContext refuses the run before any demand; (a) the Block demanded is the Block that runs; (a) minimum; (b) completed path after a handled condition; (b) clean completed path; (b) whatever a run puts into the condition runtime, only allowlisted fields come back; (e) an immediate answer is returned as it is; a ref answer is itself only when it was demanded in this call; (d) before execution; control |
| a pinned ref not treated as a ref | 1: (e) a pinned ref is a ref, and an answer outside the Value grammar is not returned |
| an answer outside the Value grammar returned | 1: (e) a pinned ref is a ref, and an answer outside the Value grammar is not returned. On the lab the test process ended with `EXIT=1` while printing the failure; the failing assertion was read from a local run of that one file |
| one token table shared by all calls | 4: (b) unhandled path; (b) whatever a run puts into the condition runtime, only allowlisted fields come back; (e) an immediate answer is returned as it is; a ref answer is itself only when it was demanded in this call; (e) a pinned ref is a ref, and an answer outside the Value grammar is not returned |

For the inputs taken once (decision 7), on the final seam:

| mutation | witness that turned red |
| --- | --- |
| the report phase reads through the caller's binding ref | (c) the binding demanded is the binding read |
| the admission demand made from the caller's binding ref | (c) the binding demanded is the binding read |
| the binding ref checked on the caller's object and then copied | (c) the binding demanded is the binding read |
| the signal not validated | (d) before execution |
| the executor handed the caller's signal | (d) before execution |
| the seam's listener not removed after the run | (d) before execution |
| the seam's listener not removed after a refusal before the run | (d) before execution |
| the executor's `execute` read again at the call | (a) every caller-supplied input is taken once, before any demand |
| the executor's `images` read again for the report | (a) every caller-supplied input is taken once, before any demand |

On the seam as it was before decisions 7, 8 and 10 took their final form. The six rows on
validating the request are superseded: that code was replaced by the provenance check above. The
two rows on marking a refusal were repeated above in their final form. The others were not
repeated; the code they mutate is unchanged:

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
