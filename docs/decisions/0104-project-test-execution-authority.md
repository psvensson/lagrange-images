# ADR 0104: Project test execution authority

Status: implemented
Proven by: test/project-test-execution-authority.test.js, test/project-conventions-tests-work-items.test.js, test/portable-runtime-collaborative.test.js

## Finding

Bead `lagrange-images-rmty`. Before this decision, `authorizedRunProjectTests` in
`src/project/conventions.js` did three things:

1. It demanded `object/read` on the Project object, lazily, just before reading the descriptor. For
   subprojects it demanded each Project just before reading it.
2. It read each test member's record (a test case, a Block, a global binding, or any object) with no
   demand at all, and followed refs out of those records with no demand.
3. It sent the test message, or invoked the Block, with no further demand and with no authority
   context on the execution.

So a principal holding only `object/read` on a Project could run any application code a test member
reached, with that code's effects. The ownership registry said the seam demanded authority on every
member target before any existence read. That was not true.

The owner's rule: a Project read grant must not become permission to execute arbitrary application
code. Discovering, inspecting and executing a test are different permissions. Execution authority is
not inferred from Project membership or from object read access. Tests can have effects.

### Red witnesses

`test/project-test-execution-authority.test.js`, run against the unchanged runner (lab, adams-gamla,
12 tests, 12 failed, receipt `2026-12-09T18-20-12-332Z`):

```text
not ok  a Project read grant alone does not execute an ungranted, effectful test target
        Missing expected rejection.
not ok  object read on every inspected record and on the receiver is not execution authority
        Missing expected rejection.
not ok  inspection of a test record is demanded before the record is read
        Missing expected rejection.
not ok  a target the runner follows is inspected before it is read
        Missing expected rejection.
not ok  every runner read follows its own demand, and every execute demand precedes the first execution
        read of project/suite/test-case/zeta must follow object/read on project/suite/test-case/zeta
not ok  the execution authority must be an issued authority context or null
        Missing expected rejection.
```

The other six tests in that file failed with `projectTestEntryResource is not a function`, because
the vocabulary did not exist yet.

## What executed code can do

Authority (ADR 0037) is execution context. Absent authority means no host capabilities (ADR 0037
decision 7). Host capabilities are the authorized image bindings (projection, mutation, creation,
object read, observation), Component host imports, and foreign-runtime calls that opt into call
authority.

Image-native execution needs no grant. ADR 0046 decision 10 (allocation), ADR 0047 decision 9
(indexed writes) and ADR 0048 decision 10 (Dictionary mutation) decide this on purpose. A send to
any object the code can reach needs no grant either.

The effect test in `test/project-test-execution-authority.test.js` proves this through the runner.
The caller holds every grant the run needs. Unless a row says otherwise, the run's execution
authority is an issued context with no grants:

| executed code | result |
| --- | --- |
| writes its own instance variable | done |
| sends to another object it reaches, which writes its own slot | done, with no grant on that object at all |
| allocates an object and stores it in its receiver | done, the object is durable |
| calls an object-read image binding on an object the CALLER may read | fails closed: `not authorized: object/read` |
| the same call with an explicit execution authority holding that grant | succeeds |
| the same call with an execution authority that lacks that grant | fails: `not authorized: object/read` |

By reading code, not tested here: a foreign-runtime binding that does not set `requireCallAuthority`
runs with no grant (`src/callable/foreign-runtime-binding.js`).

So "effect scope" has two parts with today's mechanisms:

- host capabilities are scoped by the authority context the executor receives;
- image-native effects have no scope. Nothing sandboxes them, rolls them back or makes them
  read-only. The only control is which code is allowed to start.

That is why execution needs its own exact grant.

## Decision

### 1. Three permissions

| permission | operation | resource | demanded | what it permits |
| --- | --- | --- | --- | --- |
| discover | `object/read` | each Project object | immediately before that Project's descriptor is read | member keys, roles and target refs (ADR 0080: the member records are the Project's storage) |
| inspect | `object/read` | each record the runner reads to decide what runs: the member target, then every target it follows | in rounds; all demands of a round, in canonical `(imageId, objectId)` order, before any read of that round | the record's content: receiver, language, selector, expectation, name |
| execute | `project-test/execute` | `projectTestEntryResource(entry)` for the exact entry | every planned entry, in canonical order, before any entry runs | starting that one entry, and every image-native effect its code has |

How a test member becomes an entry (`classifyTestRecord`):

- A test case is a v2 declaration or a legacy v1 one (ADR 0103). Each is read with its own rules,
  by the same classification in both runners. A malformed v2 declaration is refused: the test is
  reported failed after its record was inspected, no execute grant is demanded for it, and its
  target never runs.
- A test case with a selector runs `{kind: 'send', receiver, languageId, selector}`. The runner does
  not read the receiver, so the receiver needs no `object/read`.
- A test case's expected Value is only compared with the answer. An expected ref is never inspected
  or read.
- A test case with an empty selector makes the runner read its target. A global binding makes the
  runner read its value. Each of these reads is inspected.
- A Block that is reached runs `{kind: 'block', block}`.
- Any other object that is reached was read, so it was inspected. It runs as a send of the
  caller's `defaultSelector` (`run` by default). The language is the test case's when the object
  was followed from one, otherwise the caller's `languageId`.

### 2. Execute names one entry

The vocabulary lives with the Project conventions owner, like `smalltalk-method/read` lives with
the Smalltalk method owner:

```text
PROJECT_TEST_EXECUTE_OPERATION   'project-test/execute'
PROJECT_TEST_ENTRY_RESOURCE_V0   'project-test-entry-resource/v0'
projectTestEntryResource({kind: 'send', receiver, languageId, selector})
projectTestEntryResource({kind: 'block', block})
```

The resource is a pure, injective function of the entry. Each part is base64url-encoded, so the
`.` separator cannot occur inside a part, and the first part names the kind. Naming an entry reads
nothing. A grant for one selector does not cover another selector, another language, another
receiver or another image. `PROJECT_TEST_ENTRY_RESOURCE_V0` names this encoding, the way
`SMALLTALK_METHOD_POSITION_RESOURCE_V0` names the method position encoding. It is not part of the
resource string.

It is not a general "send" or "execute" capability, and it is not in `src/authority/`. Image-native
code never checks it. A host that withheld a general `object/execute` would wrongly believe it had
stopped sends.

### 3. Order

1. Validate caller input, including the required execution authority. This reads nothing and
   demands nothing.
2. Discover: demand each Project, then read it. The root comes first. A subproject comes after its
   parent, in traversal order, because only the parent's authorized descriptor names it.
3. Inspect, in rounds, until every test has an entry or a failure.
4. Demand `project-test/execute` for every planned entry, in canonical order.
5. Run the entries, in report order.

A denial is an `AuthorityError` for the whole run. It is never folded into a failed test result. One
missing grant runs nothing.

The chicken-and-egg is solved by what each read discloses. The Project grant discloses the member
target refs. The inspect grant on a target discloses what it names. The execute demand is computed
from inspected content and is demanded before the receiver or Block is touched. No step reads
something its caller has not been authorized to read.

### 4. Execution authority is required

The owner decided: "No default execution authority. The authorized path must refuse when the
required execution authority is absent. It must not inherit the caller's authority, select an
ambient privileged context, or silently fall back to trusted execution. The explicitly trusted
`runProjectTests` path remains separate."

So `authorizedRunProjectTests({..., executionAuthority})` requires an issued `AuthorityContext`.

- An issued context with no grants is a legitimate, explicit choice. It suits tests that run
  image-native code only.
- Absent, `undefined`, `null`, or any object that is not an `AuthorityContext`: the run is refused
  with an `AuthorityError` (`operation` and `resource` are null). This happens before any demand,
  any read and any execution.
- Why `AuthorityError`: it is how the authority owner refuses a context that is missing or not
  issued (`recordOf` in `src/authority/authority-service.js`). A missing execution authority is a
  missing authority context, so it fails closed the same way.
- The runner checks only that the value is an `AuthorityContext`. Whether it was issued by the
  runtime's authority service, and whether it is revoked, is checked by the authority owner at each
  use.
- The runner always calls `executor.execute(activation, {authority: executionAuthority})`. It never
  forwards the caller's own `authorityContext` or `require`, and never uses the trusted runner.

The authorized runner needs `invocations.sendMessage`, `invocations.invokeBlock` and
`executor.execute`. The older `executor.send` / `executor.executeBlock` shapes cannot carry an
authority, so the authorized runner refuses them.

### 5. Admission: what an admitted run binds

The owner required: "The entire authorized run must be admitted before the first test executes."

Admission is the whole run. Every test is planned and every entry is admitted before the first
entry runs. After admission the runner reads nothing and demands nothing. It runs exactly the
admitted entries, and judges each answer against the name and expectation it read while planning.

What an admitted entry binds:

- a send entry binds the receiver ref, the language and the selector;
- a Block entry binds the Block ref.

A send entry names a logical method position, not code. A send is late-bound: the method
dictionary is consulted when the send is dispatched. So the code behind an admitted send can
change after admission. The receiver's state can change too. Neither changes which entry runs.

Changes between planning and execution, each with its witness in
`test/project-test-execution-authority.test.js`. Native code has no surface to make these changes,
so each witness makes them from the host in the window test 1's own execution would have: after
test 1 has finished, before test 2 is read again or run. A runner that re-planned after admission
would see each change there:

| change after admission | what runs | witness |
| --- | --- | --- |
| a later test's Project member is retargeted | the admitted entry; the new target is never read | `a Project member retargeted after admission does not change the entry that runs` |
| a later test's declaration is rewritten (selector, expectation, name) | the admitted entry, judged against the admitted expectation and name | `a test declaration rewritten after admission does not change the entry, the expectation or the name` |
| the method bound to the admitted selector is replaced | the admitted entry, which now runs the replaced method | `a send entry names a logical method position: a method replaced after admission runs as replaced` |
| a binding the runner followed is rebound to another Block | the admitted Block; the newly bound Block is never read | `a binding rebound after admission does not change the Block that runs` |
| the execution authority is revoked | the admitted entry; its host capability use fails with `authority revoked` | `revocation after admission: the execution authority is checked at each use; the admission is not re-checked` |
| the caller's own context is revoked | the remaining admitted entries still run | the same witness |

An early effectful test and a later unauthorized test: one missing execute grant is a denial at
admission, so nothing runs and nothing changes (`one missing execute grant runs nothing at all`).

So an admitted run never silently executes a different ENTRY. It does not pin the code behind a
send. Whoever holds method replacement authority (ADR 0088) can change that code between
admission and execution. The runner does not re-check admission while it runs, and it has no
cancellation.

### 6. One classification, two drivers

`classifyTestRecord` decides what a test record means, over both test-case declaration versions.
The trusted runner reads, classifies and runs one test at a time. The authorized runner plans all tests through the same function, then
authorizes, then runs. They cannot disagree about which entry a test runs.

### 7. The trusted runner is unchanged

`runProjectTests` remains the trusted-host path. It demands nothing and runs with no authority
context, as before. The authorized runner never falls back to it.

### 8. Scope: admission control, not a sandbox

In the owner's words, this is admission control, not a sandbox for arbitrary code. It decides which
entries may start and which host capabilities their code holds. It does not limit what image-native
code does once it starts. Development tests keep running in isolated candidates (Image forks)
without unnecessary external capabilities. Nothing here exposes autonomous untrusted execution.
The development tool's host client (`test/support/dev-tool-client.js`) passes through the
execution authority its host chose. It decides nothing about it, and never uses its principal's
authority. Its principals are issued after the tests they run exist, with exact grants.

## What a caller must grant

For every test the run reaches:

```text
object/read            each Project object in the run (root and, with includeSubprojects, each subproject)
object/read            the test member's target (normally the test-case record)
object/read            each target the runner follows (empty-selector test case -> its target;
                       global binding -> its value)
project-test/execute   projectTestEntryResource of the entry that runs
```

And always an `executionAuthority`: an issued context holding exactly the host capabilities the
test code legitimately needs. For image-native tests that is a context with no grants.

## What Project membership and object read do not grant

- Membership grants nothing. It names targets.
- `object/read` on a Project discloses its test members. It does not let anyone read them or run them.
- `object/read` on a test record or a receiver does not let anyone run it.
- The caller's authority is not the test code's authority.
- An execute grant for one entry does not cover any other entry.

## Alternatives

1. **Keep the Project read only.** Rejected: it is the finding.
2. **Add `object/read` on member targets only.** Rejected: read is not execute, and tests have
   effects. The second witness pins this.
3. **Execute grant on the logical test position `{Project image, projectId, member key}`**, the way
   ADR 0087 names a method position. Rejected by the owner (2026-12-10): "No per-member execution
   grant at this stage. A member can be retargeted. A stable member key alone is not necessarily
   authority to execute whatever code happens to occupy that position later." Revisit when a host
   needs "run whatever this Project's tests are" and the same principal controls both Project writes
   and execution grants. It could then only be added as a further, conjunctive grant.
4. **A general `object/execute` or send operation in `src/authority/`.** Rejected: image-native
   code never checks it. Revisit when an image-native effect policy exists (the coherent sandbox
   ADR 0046 decision 10 anticipates).
5. **Run test code under the caller's authority context.** Rejected: test code would hold the
   tool's own read and write grants.
6. **Demand execute per test, just before it runs.** Rejected: earlier tests would have run, with
   effects, before a later denial. The fourth mutation below proves the difference.
7. **Execute grant on the current method Block.** Rejected: the Block is only known after
   resolution, the same circularity ADR 0087 corrected, and a send is late-bound anyway.
8. **A default execution authority** (`null` meaning no host capabilities). Rejected by the owner
   (2026-12-10): "No default execution authority." The authorized path refuses when it is absent
   (decision 4). An issued context with no grants states the same scope explicitly.
10. **Re-check admission before each entry**, so a revoked caller context stops the remaining
    entries. Not adopted: a refusal in the middle of a run would leave the earlier entries' effects
    with no defined report, and the owner asked for the whole run to be admitted first. Revisit when
    runs are long enough that revocation must stop them; that needs cancellation and a defined
    partial report together.
11. **Pin the method a send resolves to at admission.** Not adopted: method lookup belongs to the
    dispatch owner, and the runner would claim more than the runtime provides. Revisit when the
    dispatch owner can execute an exact method revision.
9. **Run tests in a forked image to confine effects** (`forkImageFromFrontier`). Not adopted: it
   changes identities and is a different contract. Revisit when autonomous tools need effect
   isolation rather than effect authorization.

## Honest limits

- The execute grant names an entry, not the method revisions the entry reaches. A send is
  late-bound. Whoever may replace a method (ADR 0088) changes what an execute grant runs, also after
  admission (witnessed).
- Admission is not re-checked during the run. Revoking the caller's context after admission does
  not stop the remaining admitted entries (witnessed). Revoking the execution authority stops its
  next host capability use (witnessed).
- After an entry starts, its image-native effects are unbounded.
- A foreign-runtime binding that does not opt into call authority runs with no grant.
- The runner passes no cancellation signal and sets no time bound.
- Discovery demands follow traversal order, not one canonical batch.
  `authorizedResolveNestedProjectGraph` does the same.
- An `AuthorityError` names the denied resource. The caller computed that name from data it was
  authorized to read.
- The report returns each entry's answer. An execute grant permits that.
- By code reading, not witnessed: in the trusted runner a cycle of global bindings recurses without
  bound (pre-existing). The authorized runner tracks visited refs per test and reports a cycle as a
  failed test.

## Falsification

Each mutation of `src/project/conventions.js` was applied alone, run on the lab against
`test/project-test-execution-authority.test.js`, and reverted. Each turned a specific witness red:

| mutation | witness that failed |
| --- | --- |
| no execute demands | read is not execution authority; read-after-demand timeline; exact order; one missing execute grant; another selector refused |
| no inspect demands | inspection before the record is read; followed target inspected; read-after-demand timeline; exact order |
| inspect only the first round | followed target inspected before it is read |
| execute demanded per test, before each run | one missing execute grant runs nothing; no demand after the first execution; exact order |
| inspect round not sorted | read-after-demand timeline (its canonical inspect order) |
| execute demands not sorted | exact order |
| caller's context forwarded to test code | effect test (binding passed under the caller's grant) |
| execution authority dropped | effect test (binding refused with `no authority context was supplied`); revocation after admission |
| execution authority not validated | an absent or forged execution authority refuses the run |
| subproject not demanded before its read | denied subproject stops the run; exact order |
| v2 recognition removed from the one classification (after merging ADR 0103) | followed target; timeline; exact order; missing execute; effect test; malformed v2; expected ref |
| v2 `hasExpected` read by truthiness | malformed v2 test case is reported failed and never runs |
| a default `null` execution authority (the behavior before the owner decision) | an absent or forged execution authority refuses the run |
| re-plan after admission (run the trusted runner once admitted) | rewritten declaration (a different entry ran); rebound binding (a different Block ran); retargeted member and replaced method (the runner read after the first execution); effect test; revocation |
