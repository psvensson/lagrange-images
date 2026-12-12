# ADR 0111: The authorized Common Lisp install and replace seams demand what they write

Status: implemented
Proven by: test/common-lisp-install-authority.test.js, test/common-lisp-authorized-browse.test.js

## Finding

Bead `lagrange-images-s0jj`. `authorizedInstallCommonLispProgram`,
`authorizedInstallCommonLispSystem` and `authorizedReplaceCommonLispDefinition` in
`src/language/common-lisp-browse.js` demanded `object/write` on the `namespaceId` the caller
passed, replace and system install also one `common-lisp-definition/write` on the named position,
and then called the unauthorised installer in `src/language/common-lisp.js`. That installer takes
no namespace: it always writes into `common-lisp/namespace/v1`. Four defects followed, each
confirmed by execution on main `782c3a4` (`test/common-lisp-install-authority.test.js`, lab receipt
`2026-12-11T15-53-03-899Z`: 5 tests, 4 red, 1 green control).

- **(a) Wrong namespace.** A caller holding `object/write` on any object id passed it as
  `namespaceId` and redefined the real root function `FEE`. The receipt named the object the caller
  passed. Replace had the same flaw through a package namespace id.
- **(b) Install bypasses replace.** With the namespace write grant alone, replace refused to
  redefine `FEE` and install redefined it.
- **(c) Execution.** With the namespace write grant alone and a forwarded runtime, the init form of
  `(defparameter *probe* (progn (setf *ledger* (fee 665)) 42))` ran through the executor with no
  demand and overwrote `*LEDGER*`, a variable the program does not define. `defstruct` slot
  defaults, `defclass` `:initform`s and top-level expressions of a system component ran the same
  way.
- **(d) Qualified names.** Replace with `name: 'fee'` and source `(defun vault::fee ...)` demanded
  `FEE` and redefined `VAULT::FEE`, and the reverse.

## Decision

These are the decisions as built. They are the coordinator's defaults for this repair; the owner
has not yet confirmed them (see the last section).

### 1. The plan comes before any effect

`installCommonLispProgram` is restructured, for every caller. It first expands the whole program:
package resolution, macro expansion, and the parsing of every definition form. That pass only
updates the in-memory compile context and queues each write. Nothing is written until the whole
program is expanded. The installer then describes what it is about to do
(`describeCommonLispProgramInstall`) from the expanded program and one read of the namespace, and
calls the optional `admit(plan)` callback. Only after it returns does it apply the queued
writes and install the functions and variables. The authorized seams are the only callers that
pass `admit`; the trusted installer path is the same code with no callback.

The plan is the owner's statement, not the seam's:

```text
definitions   what the source itself defines, after package resolution and macro expansion:
              {kind, name}, each once
redefines     the definitions already in the namespace that the install would overwrite,
              named by what the namespace entry holds today: {kind, name}, each once
```

### 2. (a) One namespace

The install and replace seams accept exactly the namespace the owner writes,
`COMMON_LISP_NAMESPACE_ID`. Any other `namespaceId` is refused with a `TypeError` before any
demand. It is a comparison of caller input with a constant and discloses nothing. The receipt
therefore names the namespace that was written. A package namespace is a view of the root
namespace's `PKG::NAME` entries; a definition in a package is addressed as `PKG::NAME` in the root
namespace, with `commonLispDefinitionResource(imageId, kind, 'PKG::NAME')`.

### 3. (b) Every redefinition is demanded

After `object/write` on the namespace, and before any write, the seam demands
`common-lisp-definition/write` on every entry of `redefines`, in canonical `(kind, name)` order,
with the same `commonLispDefinitionResource` the replace seam uses. An install of only new
definitions needs the namespace write alone.

A redefinition is named by what the namespace entry holds today, not by what the program calls
it. The namespace maps one name to one binding, so a function and a variable of one name share an
entry: `(defparameter fee 5)` rebinds the function `FEE` and needs `function FEE`. The same holds
for a generated function: a `defstruct` accessor or a generic function's dispatcher that lands on
an existing definition needs that definition's grant. A function that the same struct, class or
generic already generates as installed today is part of that definition and needs no grant of its
own, so reinstalling a struct needs `struct NAME` and nothing per accessor. `DEFVAR` keeps a bound
variable and is not a redefinition, except under a package-qualified name whose entry holds
something other than a variable, which it would rebind.

### 4. (d) Replace names what the source defines

Replace keeps its static check of the form and its two demands before the existence read. It then
installs through the same installer and, when the plan is admitted, requires the plan's `definitions` to be
exactly the one `{kind, name}` it demanded. The name is the owner's, after package resolution, so
`(defun vault::fee ...)` is `VAULT::FEE` and `(defun cl-user::fee ...)` is `FEE`. A mismatch is a
`SyntaxError` before any write. Anything else the form would overwrite is demanded as in 3.

### The demand set

```text
install program   object/write on the namespace object              before any read
                  common-lisp-definition/write on each redefinition  canonical (kind, name) order
install system    object/write on the namespace object              before any read
                  common-lisp-definition/write on the system         as before
                  then, per component, before that component is installed:
                  common-lisp-definition/write on each redefinition
replace           object/write on the namespace object              before any read
                  common-lisp-definition/write on the named position as before
                  common-lisp-definition/write on anything else the form would overwrite
```

## What this establishes, and what it does not

Established, each by a witness in `test/common-lisp-install-authority.test.js`:

- A program install or a replace that is refused, for a missing definition grant
  or a wrong name, has made no backend write.
- The namespace demanded is the namespace written.
- Install redefines nothing that replace would refuse under the same grants.
- Replace overwrites the definition it demanded and no other.

Not established:

- **A system is admitted one component at a time.** Each component is planned against the image
  as the earlier components left it and admitted whole before any of its writes. A refusal at a
  later component leaves the earlier components and any dependency systems installed. Every write
  that happened was authorized; the system as a whole was not admitted before its first effect. A
  function a system's earlier component creates and a later component redefines needs that
  function's grant.
- **The Common Lisp runtime is installed before the plan** on an image that does not have it yet,
  under the namespace write grant.
- **The apply is a sequence of writes.** An install that fails after admission can leave part of
  the program installed. No atomicity is claimed.
- **Positions the definition vocabulary cannot name ride the namespace write grant**: a
  `defpackage` that adds exports or uses to an existing package, `defsetf` and `(setf name)`
  expanders, and reader macros.
- **Package namespace objects** are written under the root namespace grant. Their entries share
  the root entry's binding.
- **The backing Smalltalk class** a `defstruct` or `defclass` creates or evolves, and the methods
  both add to `Object`, are written under the namespace write grant. The class is named from the
  struct or class name.
- **A new macro shadows an existing function of the same name** for code compiled later. The
  function's binding is not overwritten, so no demand is made.
- **Existence.** A caller holding the namespace write grant learns whether a name is already
  defined from whether an install is refused. That grant already included the read-for-write the
  install needs.
- **Macro and reader-macro expansion** run in the host-side expander while the program is
  expanded, before the plan. The expander is synchronous and has no image access.
- **`authorizedInstallCommonLispSystemFromArtifact` is unchanged.** It shares
  `installCommonLispSystem` but passes no `admit`, so it still accepts any `namespaceId`, demands
  no redefinition. It was not tested here.
- **Dependency systems** supplied through `systems` are installed without a
  `common-lisp-definition/write` on their own system position. Their components are admitted like
  any other.
- **`defclass` readers and accessors** were not examined beyond the generated functions rule in 3.

Changed for the trusted installer too, because it is the same code:

- A program that fails to expand now writes nothing; before, the forms ahead of the failure were
  already written.
- A slot default that runs code is compiled after the whole program is expanded, so it sees the
  macros, structs, classes and packages the program defines after it.
- A system component's source artifact is written after the component is installed, not before.

## Falsification

Each guard was removed in turn and `test/common-lisp-install-authority.test.js` run on the lab.
Every row went red on the witness named. The file was copied aside, mutated, run and copied back;
the working tree's diff was the same before and after.

```text
guard removed                                             witness that went red
the namespace check in program install                    (a) an install of only new definitions under another namespace id ...
the namespace check in replace, in system install         (a) replace and system install refuse a namespace id ...
the redefinition demands (requireInstallPlan)             (b) install does not redefine ...; (b) new definitions ...
the queued writes applied before the plan is admitted     (b) new definitions ...; (b) a definition that lands ...
the plan refusal raised after the whole install           (b) install does not redefine ...; (d) a definition write grant on FEE ...
naming a redefinition by the program's kind               (b) a definition that lands on another ...
generated functions never demanded                        (b) a definition that lands on another ...
generated functions always demanded                       (b) reinstalling a struct ...
the package DEFVAR rule                                   (b) a definition that lands on another ...
the admission not passed to a system's components         (b) a system component does not redefine ...
the component source written before the install           (b) a system component does not redefine ... (writes: 0)
the exact-definition check in replace                     (d) holding both grants ...; (d) replace names ...
```

## Decisions

For the owner to confirm:

1. A namespace-write-only install of only new definitions stays allowed.
2. The install and replace seams accept only `common-lisp/namespace/v1`; a package's definitions
   are addressed as `PKG::NAME` there.
3. A redefinition is named by what the namespace entry holds, and a struct's, class's or generic's
   own generated functions ride with it.
4. A system is admitted one component at a time.
