# ADR 0103: Project test case v2 — an explicit expectation flag

Status: implemented
Proven by: test/project-conventions-tests-work-items.test.js

## Context

The Project conventions owner (`src/project/conventions.js`) stores Project test cases as
Image objects and runs them (`createProjectTestCase`, `runProjectTests`).

A v1 test case declared without an expectation stored a ref in its `expected` slot. The ref
named a marker object at a fixed id, `lagrange-project/test-none/v1`. The runner read a ref
with that object id as "no expectation".

A release remints every record identity and drops metadata (ADR 0074). After a managed
install, the marker has a new id. The installed test case is then read as expecting a ref to
that copy. A test that passes where it was authored fails after install with
`expected {"kind":"ref",…}, got {"kind":"boolean","value":true}` (bead
`lagrange-images-dcsi`).

No reading-side rule can repair this. The reminted marker is an empty object with no behavior
and no slots. A genuine expected ref to an empty object looks exactly the same. Only the
author's intent tells them apart, and v1 does not store that intent.

## Decision

1. **Absence of an expectation is a property of the declaration.** It is stored as a
   canonical Boolean Value. It is never the identity of an object. Semantic distinctions must
   survive serialization, and a release keeps slot ids and Values but not object ids.

2. **The v2 layout.** New test cases use Shape `lagrange-project/test-case/v2`.
   `PROJECT_TEST_CASE_SHAPE_ID` now names it. Its slots:

   | slot id | Value |
   |---|---|
   | `project-test-v2-test-id` | Text, not empty |
   | `project-test-v2-name` | Text |
   | `project-test-v2-target` | unpinned ObjectRef |
   | `project-test-v2-language-id` | Text; empty means the runner default |
   | `project-test-v2-selector` | Text; empty means "run the target itself" |
   | `project-test-v2-has-expected` | canonical Boolean |
   | `project-test-v2-expected` | canonical Value |

   The Shape has no indexed part.

3. **The expectation encoding.** `has-expected` holds `{kind:'boolean', value:true}` or
   `{kind:'boolean', value:false}`. It is never read by truthiness. When it is false,
   `expected` holds exactly the filler `{kind:'boolean', value:false}`. The filler is not a
   ref, so it names no object. When it is true, `expected` holds any canonical Value. That
   includes `false`, a ref to an empty object and a ref to the test case itself. An explicit
   expected `false` and "no expectation" store the same `expected` Value and differ only in
   `has-expected`.

4. **Recognition by slot layout.** A record that carries any v2 slot id claims to be a v2
   declaration. The claim is then checked in full: the slot set is exactly the seven ids
   above, there is no indexed part, and every slot holds the Value kind in the table. When
   `has-expected` is false, `expected` must equal the filler. A declaration that fails any
   check is refused. The runner reports it failed with `malformed Project test case v2 at
   <image>/<object>: <reason>` and never runs its target. The Shape id and metadata are never
   consulted, because a release remints the one and drops the other.

5. **Version-specific slot ids.** The v1 runner recognized a test case by its Shape id or by
   the presence of the `project-test-target` slot. v2 shares no slot id with v1. An older
   runner therefore does not see a v2 record as a test case. It treats it as an ordinary
   receiver and sends it `run`. The record has no behavior, so the send fails and the older
   runner reports the test failed. It never reports a v2 test passed. Had v2 kept the v1 ids,
   an older runner would read the filler as an expected `false`, and a test whose answer is
   `false` would be reported passed.

6. **Legacy v1 is read, never written.** `createProjectTestCase` writes only v2.
   `ensureConventionShapes` no longer creates the v1 Shape or the marker. A v1 record is read
   with its original rules, unchanged:
   - An authored v1 record that names the exact fixed marker id has no expectation.
   - An installed v1 record whose marker was reminted keeps an ordinary expected ref. Its
     no-expectation tests fail after install, as they did before. The runner does not
     reinterpret them, because their structure cannot say what was meant.

   Nothing migrates v1 records automatically.

7. **Re-declaration writes v2.** `createProjectTestCase` on an existing test id, v1
   included, replaces the whole record with a v2 declaration built from the caller's
   arguments. The id stays the same and the write keeps the existing version check. It reads
   nothing from the old record except its version. This is re-saving from known authoring
   intent, not a migration, so the Shape migration owner (`src/object/migration.js`) is not
   involved. That owner copies slots or fills a constant default. It cannot express "has
   expectation unless the stored ref is the marker", and that rule would reinterpret
   installed records anyway. To repair an installed v1 test, re-declare it in the authoring
   Image and release again.

8. **Public contracts.** The signature and return value of `createProjectTestCase`, the
   `lagrange-project-test-report/v1` report and the export lists are unchanged. Only the
   value of `PROJECT_TEST_CASE_SHAPE_ID` changed, from the v1 id to the v2 id. No module in
   this repository compares against it.

## Rejected alternatives

- **Recognize the reminted marker by structure** ("an empty object with no behavior means no
  expectation"). A genuine expected ref to an empty object has the same structure. The red
  witness on bead `lagrange-images-dcsi` showed it. Revisit when: never by structure alone.
- **Use a ref to the test case itself as the marker.** Object references, self-references
  included, are legitimate Values and legitimate expectations. Reserving one takes a Value
  away from users, which is the defect this ADR removes. Revisit when: never.
- **Preserve the marker id across releases.** Bundle-local identity is the ADR 0074 contract.
  One convention must not open a hole in the graph bundle owner, and a fixed id would still
  mean nothing about intent in another Image. Revisit when: the graph bundle owner decides a
  general mechanism for identity that survives a release, for its own reasons.
- **Keep the v1 slot ids and add one slot.** An older runner would recognize the record as
  v1 and read the filler as an expected `false`, so a failing test would be reported passed.
  The test suite shows this with the frozen v1 runner. Revisit when: no runtime older than
  this ADR can open an Image that holds v2 test cases.
- **Migrate installed v1 records in bulk.** The original intent cannot be reconstructed from
  their structure, so any migration would guess. Revisit when: never automatically. An
  explicit, user-confirmed repair tool would need its own decision.

## Compatibility

| record | reader | result |
|---|---|---|
| authored v1, fixed marker id | this runner | no expectation, as before |
| installed v1, reminted marker | this runner | an expected ref, as before; not reinterpreted |
| v1 re-declared through `createProjectTestCase` | this runner | v2; correct before and after release |
| v2 | this runner | read by slot layout, before and after release |
| malformed or contradictory v2 | this runner | refused, reported failed, target not run |
| v2 | v1-era runner | not recognized as a test case; reported failed, never passed |

## Scope

This decision covers Project test cases in `src/project/conventions.js` only. It changes no
graph bundle, release, installation or migration owner. Notes and work items are unchanged.
The no-expectation rule itself is unchanged: a test without an expectation passes unless its
answer is `false` or the Smalltalk `false`/`nil` object.

## Proof

`test/project-conventions-tests-work-items.test.js` authors test cases on a durable
sqlite-backed runtime. It runs them before installation, after a managed install into a
second Image, after closing and reopening the runtime, and after a second release into a
third Image. At each moment it checks:

- no expectation with a truthy and with a falsy answer;
- an explicit expected `false`, with a `false` and with a `true` answer;
- explicit scalar expectations, matching and mismatching;
- genuine expected refs to an empty object, and to the test case itself;
- a v2 declaration on a Shape the product never wrote, recognized by layout alone;
- malformed and contradictory v2 declarations, each refused for its own reason;
- legacy v1 test cases, authored and installed, and a v1 test case re-declared as v2;
- the stored v2 layout, with the release reminting its Shape;
- a frozen extraction of the v1-era runner, which never reports a v2 test passed.

Each guard is falsified. The suite turns red when the presence check is removed in either
direction, when the filler check is removed, when `has-expected` is read by truthiness, when
v2 reuses the v1 target slot id, and when the v1-era `src/project/conventions.js` is restored.
