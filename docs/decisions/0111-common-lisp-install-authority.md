# ADR 0111: The authorized Common Lisp install and replace seams demand what they read, what they write and what they run

Status: implemented
Proven by: test/common-lisp-install-authority.test.js, test/activation-preparation-authority.test.js, test/common-lisp-authorized-browse.test.js, test/authority-resource-injectivity.test.js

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

The review of PR #418 then found, each by an executable reproduction, that the first repair left
these open. Decisions 6 to 9 and the changes to 1, 3 and 5 close them.

- A reader-macro handler was evaluated with no demand by the replace seam's read of the
  replacement text and by the read of a system definition, a dependency's included.
- The plan was not fresh. Another writer could define a name after the plan was admitted, and the
  install then overwrote it with no demand for it.
- The execute demand could first arise after writes had begun, when a body reached a macro without
  naming it.
- The namespace was read with no `object/read` demand, and the caller's own `require` was handed
  the kind of a definition it had no read grant for.
- `authorizedInstallCommonLispSystemFromArtifact` was under none of the rules. Separately, a witness
  agent confirmed on main that all four seams ran caller-supplied forms, which entered an existing
  function's Block, under write grants alone (`test/activation-preparation-authority.test.js`).
- A macro defined over a function of the same name took that function's calls with no demand for
  the function, and several positions had no resource to demand at all.

## Decision

These are the decisions as built. The owner approved decision 5 (the execute operation, its
resource, who supplies it and when it is asked) and required what decisions 6 to 9 do. The last
section lists what is left for the owner to confirm.

### 1. The plan comes before any effect

`installCommonLispProgram` is restructured, for every caller, into planning and apply.

Planning writes nothing. It reads the source, resolves packages, expands every top-level form and
parses every definition form, updating only the in-memory compile context and queueing each write.
It then declares what the program's functions and variables add to the compile context and
expands every function and method body. That is all the expansion there is: the apply reuses the
expanded bodies and expands nothing. The installer then describes what it is about to do
(`describeCommonLispProgramInstall`) from the expanded program and one read of the namespace, and
calls the optional `admit.plan(plan)` callback. Only after it returns does it apply the queued
writes and install the functions and variables. The authorized seams are the only callers that
pass `admit`; the trusted installer path is the same code with no callback.

The plan is the owner's statement, not the seam's:

```text
definitions   what the source itself defines, after package resolution and macro expansion:
              {kind, name}, each once
redefines     the definitions already in the namespace that the install would overwrite or
              take the calls of, named by what the namespace holds today: {kind, name}, each once
reads         the object ids of the Smalltalk classes the install expects to create (decision 7)
aliased       definitions whose binding already belongs to a definition of another spelling
              (decision 7); an admitted install with any is refused
executes      whether the install would run an init form or a top-level expression
```

### 2. (a) One namespace

The install and replace seams accept exactly the namespace the owner writes,
`COMMON_LISP_NAMESPACE_ID`. Any other `namespaceId` is refused with a `TypeError` before any
demand. It is a comparison of caller input with a constant and discloses nothing. The receipt
therefore names the namespace that was written. A package namespace is a view of the root
namespace's `PKG::NAME` entries; a definition in a package is addressed as `PKG::NAME` in the root
namespace, with `commonLispDefinitionResource(imageId, kind, 'PKG::NAME')`.

### 3. (b) The namespace is read and written under its grants, and every redefinition is demanded

Every seam demands `object/read` and then `object/write` on the namespace object before it reads
anything. Planning reads the namespace, so the read is the caller's to hold; a caller with the
write grant alone is refused on the read demand and learns nothing about what the namespace holds.

After those, and before any write, the seam demands `common-lisp-definition/write` on every entry
of `redefines`, in canonical `(kind, name)` order, with the same `commonLispDefinitionResource`
the replace seam uses. An install of only new functions, variables, macros and generic functions
needs the two namespace grants alone.

A redefinition is named by what the namespace entry holds today, not by what the program calls
it. The namespace maps one name to one binding, so a function and a variable of one name share an
entry: `(defparameter fee 5)` rebinds the function `FEE` and needs `function FEE`. The same holds
for a generated function: a `defstruct` accessor or a generic function's dispatcher that lands on
an existing definition needs that definition's grant. A function that the same struct, class or
generic already generates as installed today is part of that definition and needs no grant of its
own, so reinstalling a struct needs `struct NAME` and nothing per accessor. `DEFVAR` keeps a bound
variable and is not a redefinition, except under a package-qualified name whose entry holds
something other than a variable, which it would rebind.

A macro and a function of one name live at two entries and answer the same calls: once a macro
`FEE` exists, `(fee 1)` is the macro's. Defining a macro over an existing function therefore needs
`function NAME`, and defining a function where a macro exists needs `macro NAME`.

### 4. (d) Replace names what the source defines

Replace keeps its static check of the form and its two demands before the existence read. It then
installs through the same installer and, when the plan is admitted, requires the plan's `definitions` to be
exactly the one `{kind, name}` it demanded. The name is the owner's, after package resolution, so
`(defun vault::fee ...)` is `VAULT::FEE` and `(defun cl-user::fee ...)` is `FEE`. A mismatch is a
`SyntaxError` before any write. Anything else the form would overwrite is demanded as in 3.

Replace reads all of the replacement text before it counts the forms, so a reader macro defined in
one form would be used while the next is read. That read asks the evaluation gate of decision 5
like any other, on the replacement text.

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
  is one program, named by its own text; for a stored system that text is the content of the
  component's `CodeArtifact` as read. The text is named as it arrives, before it is read: two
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

Every expansion happens in planning (decision 1), with the gated context, so the gate has been
asked for every reader-macro handler, macro body and long-form `DEFSETF` body the program reaches
before the plan is admitted. That includes a macro the program does not name: one reached through
a struct constructor's slot default, or through a built-in expansion that emits its name. No
syntactic approximation is left, and the compiler's own macro context carries the same gate.

A system definition is read as data. Under admission the read of `asdSource`, the system's and
every supplied dependency's, uses a gate that refuses: a reader macro defined and used in a system
definition is a `SyntaxError`, not a demand. That is the smaller contract; a `defsystem` form
needs no reader macro. The trusted installer still evaluates one.

The order of demands is given under "The demand set". One exception to it: the program and
replace seams read the source to validate it before their first demand, so a reader-macro handler
defined and used in the same source is asked for before the namespace demands.

A literal is bound as the Value it denotes and runs nothing, so a program of literals that calls
no macro needs no execute grant. Before this decision a forwarded runtime ran even a literal
`DEFPARAMETER` init form through the executor; the values are the same. Init forms and top-level
expressions run only with a runtime that carries `invocations` and `executor`; without one they
do not run and are not demanded. Expansion happens with or without a runtime.

As in ADR 0104 this is admission control, not confinement. The admitted code runs with no
authority context, so it holds no capabilities, and its image-native effects need no grant.

### 6. The apply writes against the namespace the plan observed

The demands are made for the namespace as the plan read it. Another writer may change it between
that read and a write. From plan admission on, the installer therefore binds every namespace
entry through a session that holds the entries the plan observed and the versions of the binding
records this install has written, and never decides from a fresh read what is new.

```text
a name the plan saw unbound   created, never adopted (`publishNewGlobal`): a conflict if the name
                              has been bound since; the binding record is inserted
                              (`expectedVersion: 0`), so a record that exists under its id is a
                              conflict; the namespace mapping is written against the version read
a name the plan saw bound     rebound at the binding the plan saw, which is the one its demand
                              named
a binding this install made   rebound only while it is at the version this install left
                              (`rebindGlobalAt`)
a position no resource names  not written: it was admitted only as the definition already there
a package namespace entry     added when missing; an entry that names a binding this install did
                              not write is a conflict, never rebound through
```

These are the Image service's existing conditional single-record writes
(`putObject(..., {expectedVersion})`), used by the namespace owner
(`src/language/smalltalk-globals.js`). No second transaction mechanism is built. A conflict is a
`SmalltalkGlobalConflictError` or the backend's `VersionConflictError`; the install stops there and
writes nothing more. What it has written by then stays (see "What a refused or conflicted install
leaves"). All-or-nothing publication of an install is not established here; the path to it is the
atomic mixed publication of Bead `lagrange-images-7pe2` (PR #419), which is not merged.

### 7. Positions the definition vocabulary does not name

Each position an install can write or shadow, what names it, and what an admitted install may do
there. Creating a position that does not exist rides the two namespace grants in every row.

```text
position                          named by                  an existing one
function NAME                     function NAME             demanded (3)
variable NAME                     variable NAME             demanded (3)
macro NAME                        macro NAME                demanded (3)
  a macro over function NAME      function NAME             demanded (3)
  a function over macro NAME      macro NAME                demanded (3)
  a function, macro, rebinding    generic NAME              demanded (3): overwriting or shadowing
    variable or helper over                                 a generic dispatcher demands both the
    generic NAME                                            entry and generic NAME
struct NAME, its generated        struct NAME               demanded (3); a generated helper rides
  constructor and accessors                                 with struct NAME only while the current
                                                            binding still holds a Block generated by
                                                            struct NAME (never over a user defun,
                                                            variable, defgeneric or defmacro)
class NAME, its generated         class NAME                demanded (3), likewise
  readers and accessors
generic function NAME, its        generic NAME              demanded (3): a DEFMETHOD writes the
  methods and dispatcher                                    generic it belongs to
function signature (%SIG:NAME)    function NAME             written only with its function
the Smalltalk class behind a      the struct or class       its own: reshaped under struct NAME or
  struct or class                 that owns it today        class NAME; another definition's: that
                                                            definition is demanded; no
                                                            definition's: refused; a new class is
                                                            created insert-only (`mustCreate`), so a
                                                            concurrent class conflicts and is never
                                                            reshaped or adopted
(declare (special VAR))           variable VAR              already bound: untouched; unbound:
                                                            planned as a variable definition (refused
                                                            by replace) and created through the
                                                            session (never adopting an unmapped
                                                            binding record)
reader macro                      nothing                   an identical one is not written; a
                                                            changed one is refused
setf expander (DEFSETF and        nothing                   likewise
  (SETF NAME) functions)
package (DEFPACKAGE, IN-PACKAGE)  nothing                   likewise: a DEFPACKAGE that adds an
                                                            export or a use is refused
package namespace entry           nothing                   never rebound through (6)
a name in another case (|fee|)    nothing                   refused: its binding id is FEE's
```

The refusals are `TypeError`s raised in planning, before any demand of decision 3 and before any
write. "Refused" here means refused under authority; the trusted installer is unchanged.

The Smalltalk class is the one position that needs a read to decide. A struct or class gets a
backing class named from its name (`MY-POINT` and `my-point` both give `MyPoint`). When no struct
or class in the namespace owns that class, the install expects to create it and must know it does
not exist: the plan lists its object id in `reads`, the seam demands `object/read` on it, and the
owner then reads it and refuses if it is there. During apply, creating that planned-new class uses
insert-only admission (`mustCreate: true` -> `createObjects` in `src/graph/ensure-records.js`), so
a class created concurrently after the plan read conflicts (`SmalltalkKernelConflictError`) and is
never reshaped or adopted. So a new struct or class needs `object/read` on
`smalltalk/class/<Name>` beside the namespace grants. Without that rule `(defstruct object ...)`
reshaped the kernel class `Object`, and a `defclass` reshaped the class behind a struct of the
same name with no demand for the struct.

No operation is added for any of these. Naming reader macros, setf expanders, packages and
foreign Smalltalk classes so that a grant could admit changing them is a vocabulary decision left
to the owner.

### 8. The stored-system seam is under the same rules

`authorizedInstallCommonLispSystemFromArtifact` accepts only `common-lisp/namespace/v1`, demands
the namespace read and write, then `object/read` on the system `CodeArtifact` before reading it,
`common-lisp-definition/write` on each system and `object/read` on each component artifact, as
before. It then passes the owner the same admission the system seam passes. Each component's
stored text is one program: planned, admitted on the SHA-256 of the text read from the artifact,
and bound through the session, exactly as a supplied component is.

### 9. A dependency system supplied with the call is demanded

`authorizedInstallCommonLispSystem` demands `common-lisp-definition/write` on the system position
of every dependency system it installs from `systems`, when the owner reaches it and before that
dependency's first write.

### The demand set

In the order they are made. Every demand precedes the first write of the unit it admits.

```text
install program   object/read on the namespace object                before any read
                  object/write on the namespace object
                  common-lisp-program/execute on the program          only if the install evaluates
                                                                      the program's code; asked at
                                                                      the first evaluation, at the
                                                                      latest when the plan is
                                                                      admitted
                  common-lisp-definition/write on each redefinition   canonical (kind, name) order
                  object/read on each backing class to be created     by object id
install system    object/read, object/write on the namespace object  before any read
                  common-lisp-definition/write on the system
                  then, per dependency system supplied with the call, as the owner reaches it:
                  common-lisp-definition/write on that system
                  then, per component, before that component is installed:
                  the program demands from common-lisp-program/execute on, for the component
stored system     object/read, object/write on the namespace object  before any read
                  object/read on the system artifact                  before it is read
                  common-lisp-definition/write on the system
                  object/read on each component artifact, and the same for each dependency system
                  then, per component, the program demands as above, on the stored text
replace           object/read, object/write on the namespace object  before any read
                  common-lisp-definition/write on the named position  before the existence read
                  common-lisp-program/execute on the replacement      only if it is evaluated
                  common-lisp-definition/write on anything else the form would overwrite
                  object/read on a backing class to be created
```

## What this establishes, and what it does not

Established, each by a witness in `test/common-lisp-install-authority.test.js` unless another
file is named:

- Every demand of a program install, of a replace and of each system component precedes that
  unit's first write. A refusal for a missing namespace grant, definition grant, execute grant or
  class read, for a wrong name, or for a change to a position nothing names, has made no backend
  write of that unit and run nothing. The one write that can precede the plan is the installation
  of the Common Lisp runtime on an Image that lacks it (see below).
- The execute demand precedes the first evaluation in every position examined, also when a body
  reaches a macro it does not name. A gate placed after the evaluation is caught at each of the
  three expander entries, by a body that fails when it runs.
- The namespace demanded is the namespace written and read. A caller without `object/read` on it
  is refused before it is read.
- Install redefines nothing that replace would refuse under the same grants.
- Replace overwrites the definition it demanded and no other.
- With the execute grant withheld, no reader-macro handler, macro body, long-form `DEFSETF` body,
  init form, slot default or component top-level expression of the program is evaluated, in all
  four seams. `test/activation-preparation-authority.test.js` observes this at the backend for six
  entries: the existing function's Block is not prepared, its record and code artifact are not
  read, and its effect is not written, while a fully granted call reaches all three.
- Holding every read and write grant does not admit evaluation; holding the execute grant does not
  admit a redefinition.
- An execute grant for another text, another Image or another namespace does not admit the
  program.
- A definition another writer makes after the plan was admitted is not overwritten. The witness
  lets another writer define the name before each backend call the install makes after admission:
  whenever that writer's install completes, its definition stands and this install ends in a
  conflict.
- The stored-system seam refuses another namespace id, demands the redefinitions of each stored
  component, and evaluates a stored component's code only under the execute grant on that stored
  text.
- On an Image without the Common Lisp runtime, an authorized install installs the runtime and
  evaluates nothing through the executor, and nothing of the caller's, before the execute demand.

Not established:

- **The execute grant is not a closure authorization.** It authorizes evaluating this text in this
  namespace, including whatever the text reaches while it is evaluated: macros, setf expanders and
  reader macros installed earlier by anyone, and every function an init form or a top-level
  expression calls. The grant names the text, not that closure. A caller who can define a macro
  under the namespace grants changes what a later admitted program evaluates, and nothing here
  detects it. No complete executable-closure authorization is claimed.
- **All-or-nothing publication.** The apply is a sequence of single-record conditional writes.
  See the next section for what a conflict leaves.
- **Linearizable freshness for redefinitions.** Decision 6 keeps an install from overwriting what
  its plan did not demand. For a definition the plan did demand, the install overwrites whatever
  value that binding holds when it gets there, another writer's newer one included: the caller
  holds that definition's grant. If another writer unmaps and remaps a demanded name between plan
  and write, the install writes the binding record the plan saw, which the name no longer maps to.
- **A system is admitted one component at a time.** Each component is planned against the Image
  as the earlier components left it and admitted whole before any of its writes. A refusal at a
  later component leaves the earlier components and any dependency systems installed. Every write
  that happened was authorized; the system as a whole was not admitted before its first effect. A
  function a system's earlier component creates and a later component redefines needs that
  function's grant.
- **The Common Lisp runtime is installed before the plan** on an Image that does not have it yet,
  under the two namespace grants. Its content is fixed and nothing of the caller's is read or
  evaluated to install it, but it is a durable write that precedes the program's demands, and a
  refused install leaves it there.
- **Other records an admitted install writes under the namespace grants**, none of them an
  existing definition: code artifacts and blocks under ids derived from the definition's name or
  content, interned symbols, the entry for a new backing class in the Smalltalk global namespace,
  the `isClStruct_NAME` and `isClClass_NAME` methods a struct or class adds to `Object` (their
  bodies are fixed), and entries in package namespace objects. (Unbound variables declared with
  `(declare (special ...))` are planned as variable definitions — so `replace` refuses them — and
  are created through the observed session via `publishNewGlobal`, so an unmapped binding record
  conflicts rather than being adopted.)
- **Existence under a held grant.** A caller holding the namespace read and write grants learns
  from a refusal which names are defined and of what kind; that is what the read grant is. A
  caller holding `object/read` on a class id learns whether that class exists. A conflict tells a
  caller that a name or a record under a derived id came into existence.
- **Stored function sources are read without the gate.** To expand macros that call earlier
  functions, the owner re-reads the stored source of each function in the namespace. Each is one
  printed `DEFUN` form, and a reader macro can only be used by a form after the one that defines
  it, so no handler runs. This was established by reading the code, not by a witness.
- **Defining is not evaluating.** A `DEFMACRO`, `DEFSETF` or reader macro is installed under the
  namespace grants (a new one) or its definition grant. Its body is evaluated when some later
  program uses it: under that program's execute demand through these seams, and with no demand in
  a trusted caller.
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
- **Trusted callers ask nothing.** `installCommonLispProgram` and `installCommonLispSystem`
  without `admit`, `installCommonLispSystemFromArtifact` without `admit`,
  `evaluateCommonLispSource` and the compile functions make no demand, bind without the session,
  and may change every position of decision 7.
- **`DEFCONSTANT`** is not a definition form of this installer and was not examined.

## What a refused or conflicted install leaves

A refusal at or before plan admission (`AuthorityError`, or the `TypeError`s and `SyntaxError`s of
decisions 2, 4, 5 and 7) leaves nothing of the program or component it refused. What can already
be there:

- the Common Lisp runtime, if the Image lacked it;
- for a system, every earlier component, each admitted on its own, the earlier components' source
  artifacts, and every dependency system installed before it. The system's own record is written
  last and is absent.

An install that stops after plan admission, on a conflict with another writer or on an error
while compiling a body (a call to an unbound function is found then), has made some of its
admitted writes and makes no more. Every one of them was demanded or was the creation of something
new. It can leave:

- the macro, struct, class, generic, package, setf-expander and reader-macro records of the forms
  it got to, with their code artifacts, and the backing classes it created or reshaped;
- new function and variable names bound to `nil`: the installer binds every new name before it
  compiles the first body, and a name it did not reach stays that way;
- a binding record inserted for a new name whose namespace mapping then conflicted. The name is
  not defined, and the record makes a later authorized install of that name conflict, because a
  new binding is inserted, never adopted;
- the functions and variables it finished, in their new versions, beside the ones it did not
  reach, in their old;
- entries added to package namespace objects.

A retry plans against the Image as it then is. The names the first attempt created are
redefinitions for the retry and need their definition grants. A backing class the first attempt
created for a struct or class whose own record it did not reach has no owning definition, so the
retry of that struct or class is refused. Repair of either is a trusted installation. The path to
an install that leaves nothing is the atomic mixed publication of Bead `lagrange-images-7pe2`.

## Changed for the trusted installer too

It is the same code, so these hold with no `admit`:

- A program that fails to expand, a function or method body included, now writes nothing; before,
  the forms ahead of the failure were already written.
- A slot default that runs code is compiled after the whole program is expanded, so it sees the
  macros, structs, classes and packages the program defines after it.
- A system component's source artifact is written after the component is installed, not before.
- `nil`, `t`, integer and string `DEFPARAMETER`/`DEFVAR` init forms are bound directly. With a
  runtime the values are the same as before. Without one, `t` is now `T`; it was `nil`.

## Falsification

Each guard was removed in turn and the relevant witness suite (`test/common-lisp-install-authority.test.js`,
plus `test/activation-preparation-authority.test.js` where noted) was run on the lab.
Every row went red on the witness named. The file was copied aside, mutated, run and copied back;
the working tree's diff was the same before and after.
Rows marked `*` were run on 2026-12-11, before decision 5 was reworked to the owner's decisions;
rows marked `†` were run on 2026-12-12 during the decision-5 rework (with the strict-encoding row
after `origin/main` `e1bf6ce` was merged); unmarked rows were run on 2026-12-12 on the round-3 tree
(with `r30` verifying that removing the compiler's structural `evaluation` pass-through leaves all
64 tests green, since planning already expands every body).

```text
  guard removed                                             witness that went red
† the namespace check in program install                    (a) an install of only new definitions under another namespace id ...
* the namespace check in replace, in system install         (a) replace and system install refuse a namespace id ...
  the namespace check in stored-system install              (a)(b)(c) the stored-system seam is under the same rules ...
  namespace object/read not demanded                        (a) the namespace is read under object/read ... (33 tests red)
  replace seam reads replacement text with no gate          (c) a reader-macro handler in replacement text or in a system definition ...
  system seam reads system definition with no gate          (c) a reader-macro handler in replacement text or in a system definition ...
  owner reads dependency system definition with no gate     (c) a reader-macro handler in replacement text or in a system definition ...
  stored-system seam passes no admission to owner           (a)(b)(c) the stored-system seam ...; witness: authorizedInstallCommonLispSystemFromArtifact ...
  stored-system seam admits evaluation without asking       (a)(b)(c) the stored-system seam ...; witness: authorizedInstallCommonLispSystemFromArtifact ...
  stored-system seam does not demand the plan               (a)(b)(c) the stored-system seam is under the same rules ...
* the redefinition demands (requireInstallPlan)             (b) install does not redefine ...; (b) new definitions ...
* the queued writes applied before the plan is admitted     (b) new definitions ...; (b) a definition that lands ...
† the plan refusal raised after the whole install           (b) install does not redefine ...; (d) a definition write grant on FEE ...
* naming a redefinition by the program's kind               (b) a definition that lands on another ...
* generated functions never demanded                        (b) a definition that lands on another ...
* generated functions always demanded                       (b) reinstalling a struct ...
* the package DEFVAR rule                                   (b) a definition that lands on another ...
* the admission not passed to a system's components         (b) a system component does not redefine ...
* the component source written before the install           (b) a system component does not redefine ... (writes: 0)
† the exact-definition check in replace                     (d) holding both grants ...; (d) replace names ...
  bodies expanded gated only while writing (not planning)   (c) a body that reaches a macro without naming it ...; (c) the execute demand precedes ...
  DEFMACRO body: evaluate, then ask                         (c) the execute demand precedes every evaluation ...; (c) on an Image without the Common Lisp runtime ...
  long-form DEFSETF body: evaluate, then ask                (c) the execute demand precedes every evaluation ...
  reader-macro handler: evaluate, then ask                  (c) the execute demand precedes ...; (c) a reader-macro handler in replacement text ...
† the gate on the install's compile context                 (c) the execute demand precedes ...; (c) a system component read with a reader macro ...
† the gate on the seam's read of the program text           (c) the execute demand precedes every evaluation ...
  admitted install binds without the session                (b) a definition another writer makes ...; unmapped binding record; package entry; identical unnameable
  publishNewGlobal binding record without insert-only       (b) a binding record that exists unmapped ...; (b) a definition another writer makes ...
  publishNewGlobal name bound since plan not a conflict     (b) a definition another writer makes after the plan was admitted ...
  session does not chain on the version it wrote            (b) a definition another writer makes after the plan was admitted ...
  rebindGlobalAt ignores the expected version               (b) a definition another writer makes after the plan was admitted ...
  package entry naming another binding rebound through      (b) a package entry that names another binding is never written through
  identical re-definition of unnameable position rewritten  (b) an identical re-definition of a position no resource names writes nothing ...
  macro over function: function not demanded                (b) a macro and a function of one name answer the same calls ...
  function over macro: macro not demanded                   (b) a macro and a function of one name answer the same calls ...
  change to existing reader macro / setf / package allowed  (b) an existing reader macro, setf expander or package ...
  name sharing another spelling's binding not refused       (b) a name spelled in another case shares the binding ...
  backing class of another definition not demanded          (b) a struct or class does not reshape a Smalltalk class ...
  existing Smalltalk class with no owner not refused        (b) a struct or class does not reshape a Smalltalk class ...
  read of a new backing class not demanded                  (b) a struct or class does not reshape ...; (b) new definitions ...; (c) literal init forms ...
  dependency system not demanded                            (b) a dependency system supplied with the call needs its own system grant ...
  alreadyGenerated waives helper without checking owner     (b) reinstalling a class or struct waives its generated helper only while that owner still owns the binding ...
  alreadyGenerated skips macro overwrite check              (b) reinstalling a class or struct waives its generated helper only while that owner still owns the binding ...
  defmacro over defgeneric does not demand generic NAME     (b) overwriting or shadowing an existing defgeneric via defun, defmacro, defparameter or function replace ...
  defun/helper over defgeneric does not demand generic NAME (b) overwriting or shadowing an existing defgeneric ...; (b) reinstalling a class or struct ...
  defparameter over defgeneric does not demand generic NAME (b) overwriting or shadowing an existing defgeneric via defun, defmacro, defparameter or function replace ...
  new backing class allows evolution/adoption on race       (b) a backing Smalltalk class created concurrently after plan.reads saw it absent conflicts ...
  unbound declared specials omitted from plan.definitions   (b) (declare (special ...)) does not create a new global during replace ...
  specialVariablesDeclared ignores session (publishGlobal)  (b) (declare (special ...)) does not create a new global during replace and never adopts ...
  no admission for init forms and top-level expressions     (c) a namespace write grant alone ... (19 tests red, including all 6 witnesses in activation-preparation-authority)
  execute demanded after the plan demands                   (c) execution and definition write are separate ...; (c) the execute demand precedes ... (5 tests red)
† a gate that admits without asking                         (c) a namespace write grant alone ...; (c) only the execute grant supplies ...
† the seam's execution admission (a no-op instead)          (c) a namespace write grant alone ...; (c) only the execute grant supplies ...
† the program identity left out of the resource             (c) the execute resource names one program text ...; (c) each system component ...
† the namespace left out of the resource                    (c) the execute resource names one program text ...
† the Image left out of the resource                        (c) the execute resource names one program text ...
† the parts joined without encoding                         (c) the execute resource names one program text ...
† a system's components admitted on the system text         (c) each system component is admitted on its own text
† replace admitted on another text                          (c) replacing a variable with an init form that runs code ...
† the strict encoding of the program text (lossy instead)   commonLispProgramResource (program text) in test/authority-resource-injectivity.test.js
* no init form is a literal                                 (c) literal init forms run nothing ...
* slot defaults not counted as executing                    (c) a struct slot default or class initform ...
* top-level expressions not counted as executing            (c) a system component's top-level expression ...
* variable init forms not counted as executing              (c) a namespace write grant alone ...
```

## Decisions

Approved or required by the owner:

- `common-lisp-program/execute` as the operation, bound to the Image, the namespace and the
  identity of the exact program text; supplied only by its own grant; asked before any evaluation
  of the program's code; separate from definition write authority in both directions.
- The stored-system seam is closed under the same rules (decision 8).
- No demand is first discovered after an admitted unit's writes have begun (decisions 1 and 5).
- Read authority is required where records are read: the namespace (decision 3) and a backing
  class to be created (decision 7).
- A system may be admitted one component at a time, provided partial completion is reported and
  each completed component was authorized on its own.

For the owner to confirm:

1. An install of only new definitions stays allowed under the two namespace grants.
2. The install and replace seams accept only `common-lisp/namespace/v1`; a package's definitions
   are addressed as `PKG::NAME` there.
3. A redefinition is named by what the namespace entry holds, and a struct's, class's or generic's
   own generated functions ride with it.
4. The program identity is the SHA-256 of the source text; for a system, one program per
   component file.
5. `nil`, `t`, integers and strings (and, for slot defaults, keywords and quoted symbols) are
   literals that evaluate nothing; forms that arrive already read cannot be admitted for
   evaluation.
6. A new struct or class needs `object/read` on the id of the Smalltalk class it will create. This
   is a demand the first repair did not make. The alternative is to make no demand and let the
   class creation conflict while writing, which leaves partial state and discloses the same fact.
7. A system definition under authority may not define and use a reader macro. The alternative is
   to demand `common-lisp-program/execute` on the system definition text.
8. Changes to an existing reader macro, setf expander or package, and to a Smalltalk class no
   definition owns, are refused under authority. Admitting them needs a resource for each, which
   is a vocabulary decision.
9. Whether an authorized install may install the Common Lisp runtime on an Image that lacks it.
   Today it may, before its plan, under the namespace grants. Refusing it would make the
   runtime's installation a trusted step and would remove the one write that precedes a demand.
10. Whether the other records of "Not established" (the Smalltalk global entry of a new backing
    class, the predicate methods on `Object`, package namespace objects) should have demands of
    their own.
