# ADR 0111: The authorized Common Lisp install and replace seams demand what they write and what they run

Status: implemented
Proven by: test/common-lisp-install-authority.test.js, test/common-lisp-authorized-browse.test.js, test/authority-resource-injectivity.test.js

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

These are the decisions as built. The owner approved decision 5 (the execute operation, its
resource, who supplies it and when it is asked). Decisions 1 to 4 are the coordinator's defaults
for this repair (see the last section).

### 1. The plan comes before any effect

`installCommonLispProgram` is restructured, for every caller. It first expands the whole program:
package resolution, macro expansion, and the parsing of every definition form. That pass only
updates the in-memory compile context and queues each write. Nothing is written until the whole
program is expanded. The installer then describes what it is about to do
(`describeCommonLispProgramInstall`) from the expanded program and one read of the namespace, and
calls the optional `admit.plan(plan)` callback. Only after it returns does it apply the queued
writes and install the functions and variables. The authorized seams are the only callers that
pass `admit`; the trusted installer path is the same code with no callback.

The plan is the owner's statement, not the seam's:

```text
definitions   what the source itself defines, after package resolution and macro expansion:
              {kind, name}, each once
redefines     the definitions already in the namespace that the install would overwrite,
              named by what the namespace entry holds today: {kind, name}, each once
executes      whether the install would run an init form or a top-level expression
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

### 5. (c) Evaluating a program's code is its own operation, bound to that program

Read authority and write authority never become execution authority. One operation is added
beside the definition operations in `src/language/common-lisp-definition-resource.js`, following
ADR 0104's `project-test/execute`:

```text
operation   COMMON_LISP_PROGRAM_EXECUTE_OPERATION   'common-lisp-program/execute'
resource    commonLispProgramResource(imageId, source, {namespaceId})
            = part(imageId) . part(namespaceId) . part('sha256:' + hex digest of the source text)
```

**What the resource names.**

- The Image the program is installed into.
- The namespace it is installed into. The seams accept one, `common-lisp/namespace/v1` (decision
  2), so that is the namespace named.
- The program identity: the SHA-256 of the UTF-8 bytes of the exact source text. For a program
  install and for replace the program is the `source` argument. For a system each component file
  is one program, named by its own text. The text is named as it arrives, before it is read: two
  texts that read to the same forms are two programs.

**Why two programs or two namespaces never share a name.** Each part is encoded on its own with
the encoder `commonLispDefinitionResource` uses, base64url of the strict UTF-8 bytes (ADR 0108),
whose alphabet has no `.`. Ill-formed text is refused, never replaced by U+FFFD, in the Image id,
the namespace id and the program text alike. A resource string therefore splits back into exactly its three parts, and differs when
the Image, the namespace or the identity differs. Two different texts have the same identity only
if SHA-256 collides. Demands are exact `(operation, resource)` pairs, so the name cannot be
confused with a resource of another operation.

**The text demanded is the text evaluated.** The seam hands the reader the same string it names
in the demand. For a system the owner passes `admit.execution` the component string it is about
to read. Forms that reach a seam already read have no text; `commonLispProgramResource` refuses
them, so they install only if nothing of theirs needs evaluating.

**Who supplies it.** Only a grant of this operation on this resource. No `object/read`,
`object/write` or `common-lisp-definition/write` grant implies it, and it implies none of them: a
caller with the execute grant still needs every write demand of decisions 2 to 4.

**When it is asked: before the first evaluation of the program's code.** An install evaluates
program code in five places:

```text
while the source is read      a reader-macro handler
while it is expanded          a DEFMACRO body with its lambda-list defaults, including a macro
                              already in the image that the program calls
                              a long-form DEFSETF body
while it is installed         a DEFPARAMETER or DEFVAR init form that is not nil, t, an integer or
                              a string; a DEFSTRUCT slot default or DEFCLASS :initform that is not
                              one of those, a keyword or a quoted symbol
after a system component      the component's top-level expressions
```

The first three run in the host-side expander. They are its only entries into program code
(`invokeReaderMacroHandler`, the `defmacro` branch of `macroexpand1CommonLispForm`, the
`defsetf-long` branch of `expandSetfSingle`), and each asks a gate first
(`requireEvaluationAdmitted`). A macro context built for an admitted install carries the gate; a
context without one is a trusted caller's and asks nothing. The gate calls the seam's
`admit.execution(source)` synchronously. A refusal is thrown from inside the expander with
nothing of the program evaluated.

The last two run through the executor. `plan.executes` says whether the install has any, by one
predicate (`commonLispInitFormExecutes`) that the installer also uses, and the gate is asked when
the plan is admitted, before any write.

The installer expands function and method bodies while it writes. So that a refusal precedes
every write, it asks at plan admission whether any form contains a list headed by the name of a
`DEFMACRO` macro or of a long-form `DEFSETF` place (`expansionEvaluatesProgramCode`), and has the
evaluation admitted then. That check is syntactic and conservative: a quoted or locally shadowed
occurrence counts.

The order of demands is therefore: `object/write` on the namespace, then
`common-lisp-program/execute`, then each redefinition. One exception: the program seam reads the
source to validate it before its first demand, so a reader-macro handler defined and used in the
same source is asked for before the namespace write.

A literal is bound as the Value it denotes and runs nothing, so a program of literals that calls
no macro needs no execute grant. Before this decision a forwarded runtime ran even a literal
`DEFPARAMETER` init form through the executor; the values are the same. Init forms and top-level
expressions run only with a runtime that carries `invocations` and `executor`; without one they
do not run and are not demanded. Expansion happens with or without a runtime.

As in ADR 0104 this is admission control, not confinement. The admitted code runs with no
authority context, so it holds no capabilities, and its image-native effects need no grant.

### The demand set

```text
install program   object/write on the namespace object              before any read
                  common-lisp-program/execute on the program         only if the install evaluates
                                                                     the program's code
                  common-lisp-definition/write on each redefinition  canonical (kind, name) order
install system    object/write on the namespace object              before any read
                  common-lisp-definition/write on the system         as before
                  then, per component, before that component is installed:
                  common-lisp-program/execute on the component       only if it is evaluated
                  common-lisp-definition/write on each redefinition
replace           object/write on the namespace object              before any read
                  common-lisp-definition/write on the named position as before
                  common-lisp-program/execute on the replacement     only if it is evaluated
                  common-lisp-definition/write on anything else the form would overwrite
```

## What this establishes, and what it does not

Established, each by a witness in `test/common-lisp-install-authority.test.js`:

- A program install or a replace that is refused, for a missing definition grant, a missing execute grant
  or a wrong name, has made no backend write and run nothing.
- The namespace demanded is the namespace written.
- Install redefines nothing that replace would refuse under the same grants.
- Replace overwrites the definition it demanded and no other.
- With the execute grant withheld, no reader-macro handler, macro body, long-form `DEFSETF` body,
  init form, slot default or component top-level expression of the program is evaluated, and in
  each witnessed position the refusal precedes every write.
- Holding every read and write grant does not admit evaluation; holding the execute grant does not
  admit a redefinition.
- An execute grant for another text, another Image or another namespace does not admit the
  program.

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
- **A refusal after writes began, in one unwitnessed case.** If a macro is named like a function
  that a built-in expansion emits, a body can reach it without naming it. The gate still asks
  before that macro body is evaluated, but the installer is already writing by then.
- **Defining is not evaluating.** A `DEFMACRO`, `DEFSETF` or reader macro is installed under the
  namespace write grant. Its body is evaluated when some later program uses it: under that
  program's execute demand through these seams, and with no demand in a trusted caller.
- **The gate covers the entries found by reading the expander.** Three entries lead into
  `evalMacroForm`; each has a falsifier. A host function supplied as a macro or reader handler is
  host code and is not gated.
- **The same demand can be made twice** in one call, by the seam's read and by the owner. A
  demand is a check and changes nothing.
- **SHA-256 collision resistance** is assumed for the program identity.
- **`DEFVAR` is counted as executing** whenever its init form is not a literal, also when the
  variable is already bound and the form would be skipped.
- **Execution without a forwarded runtime is not refused, it does not happen.** A non-literal init
  form is then bound to `nil`, as before.
- **Trusted callers are unchanged.** `installCommonLispProgram` without `admit`,
  `evaluateCommonLispSource` and the compile functions ask nothing.
- **`authorizedInstallCommonLispSystemFromArtifact` is unchanged.** It shares
  `installCommonLispSystem` but passes no `admit`, so it still accepts any `namespaceId`, demands
  no redefinition, and evaluates with no execute demand. It was not tested here.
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
- `nil`, `t`, integer and string `DEFPARAMETER`/`DEFVAR` init forms are bound directly. With a
  runtime the values are the same as before. Without one, `t` is now `T`; it was `nil`.

## Falsification

Each guard was removed in turn and `test/common-lisp-install-authority.test.js` run on the lab.
Every row went red on the witness named. The file was copied aside, mutated, run and copied back;
the working tree's diff was the same before and after.
Rows marked `*` were run on 2026-12-11, before decision 5 was reworked to the owner's decisions;
that rework left those guards as they were. The other rows were run on 2026-12-12 on the final
tree; the strict-encoding row after `origin/main` (`e1bf6ce`) was merged.

```text
  guard removed                                             witness that went red
  the namespace check in program install                    (a) an install of only new definitions under another namespace id ...
* the namespace check in replace, in system install         (a) replace and system install refuse a namespace id ...
* the redefinition demands (requireInstallPlan)             (b) install does not redefine ...; (b) new definitions ...
* the queued writes applied before the plan is admitted     (b) new definitions ...; (b) a definition that lands ...
  the plan refusal raised after the whole install           (b) install does not redefine ...; (d) a definition write grant on FEE ...
* naming a redefinition by the program's kind               (b) a definition that lands on another ...
* generated functions never demanded                        (b) a definition that lands on another ...
* generated functions always demanded                       (b) reinstalling a struct ...
* the package DEFVAR rule                                   (b) a definition that lands on another ...
* the admission not passed to a system's components         (b) a system component does not redefine ...
* the component source written before the install           (b) a system component does not redefine ... (writes: 0)
  the exact-definition check in replace                     (d) holding both grants ...; (d) replace names ...
  the gate at the DEFMACRO body                             (c) the execute demand precedes every evaluation ...
  the gate at the long-form DEFSETF body                    (c) the execute demand precedes every evaluation ...
  the gate at the reader-macro handler                      (c) the execute demand precedes ...; (c) a system component read with a reader macro ...
  the gate on the install's compile context                 (c) the execute demand precedes ...; (c) a system component read with a reader macro ...
  the gate on the seam's read of the program text           (c) the execute demand precedes every evaluation ...
  the early admission for bodies that call a macro          (c) the execute demand precedes every evaluation ... (writes: 0)
  the admission for init forms and top-level expressions    (c) a namespace write grant alone ...; (c) only the execute grant supplies ...
  a gate that admits without asking                         (c) a namespace write grant alone ...; (c) only the execute grant supplies ...
  the seam's execution admission (a no-op instead)          (c) a namespace write grant alone ...; (c) only the execute grant supplies ...
  execute demanded after the definition writes              (c) execution and definition write are separate requirements ...
  the program identity left out of the resource             (c) the execute resource names one program text ...; (c) each system component ...
  the namespace left out of the resource                    (c) the execute resource names one program text ...
  the Image left out of the resource                        (c) the execute resource names one program text ...
  the parts joined without encoding                         (c) the execute resource names one program text ...
  a system's components admitted on the system text         (c) each system component is admitted on its own text
  replace admitted on another text                          (c) replacing a variable with an init form that runs code ...
  the strict encoding of the program text (lossy instead)   commonLispProgramResource (program text) in test/authority-resource-injectivity.test.js
* no init form is a literal                                 (c) literal init forms run nothing ...
* slot defaults not counted as executing                    (c) a struct slot default or class initform ...
* top-level expressions not counted as executing            (c) a system component's top-level expression ...
* variable init forms not counted as executing              (c) a namespace write grant alone ...
```

## Decisions

Approved by the owner:

- `common-lisp-program/execute` as the operation, bound to the Image, the namespace and the
  identity of the exact program text; supplied only by its own grant; asked before any evaluation
  of the program's code; separate from definition write authority in both directions.

For the owner to confirm:

1. A namespace-write-only install of only new definitions stays allowed.
2. The install and replace seams accept only `common-lisp/namespace/v1`; a package's definitions
   are addressed as `PKG::NAME` there.
3. A redefinition is named by what the namespace entry holds, and a struct's, class's or generic's
   own generated functions ride with it.
4. A system is admitted one component at a time.
5. The program identity is the SHA-256 of the source text; for a system, one program per
   component file.
6. `nil`, `t`, integers and strings (and, for slot defaults, keywords and quoted symbols) are
   literals that evaluate nothing; forms that arrive already read cannot be admitted for
   evaluation.
7. The early check for bodies that call a macro is syntactic, so a quoted or shadowed macro name
   also asks for the execute grant.
