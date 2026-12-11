# ADR 0108: Identifier text is well-formed Unicode, refused where it is derived and where it is admitted

Status: implemented
Proven by: test/authority-resource-injectivity.test.js

ADR 0105 is the number of a proposed, inactive decision on a draft branch.

## Finding

Bead `lagrange-images-d9ga`. ADR 0039 decision 5 made the authority resource name injective over
the separator: each part is `base64url(utf8(text))`, and base64url cannot contain the `.` that
joins the parts. It was not injective over the text itself.

A JS string is a sequence of UTF-16 code units and may hold a lone surrogate. A lone surrogate has
no UTF-8 encoding, and `TextEncoder` replaces it with U+FFFD. So the id `p\uD800` and the id
`p�`, which are different ids, encoded to the same bytes and had the same resource name.

Nothing refused such an id. On the mock backend both ids were admitted and stored as different
records. Executed on main at `782c3a4`:

- a caller holding `object/read` on Project `p�` read the different Project `p\uD800`;
- a caller holding `object/write` on Project `p�` renamed the different Project `p\uD800`;
- a grant on an object in Image `i�` reached the same object id in the different Image
  `i\uD800`.

The census of the bead found the same encoder in every authority resource name (object, foreign
runtime call, Smalltalk method position, Common Lisp definition, Project test entry), in the
branch head object id, in the object version token and the method position token, and in the
Lagrange adapter's primary key and stream route. On the durable backend two such ids did not stay
apart: they addressed one row and one history stream.

Grants are never persisted (`AuthorityService` keeps them in memory), no stored resource string
exists, and no id in the repository's sources, fixtures or tests holds a lone surrogate.

## Decision

### 1. An identifier is well-formed Unicode text

Text that names something is non-empty, well-formed Unicode: every surrogate code unit is half of
a pair. This is the whole rule. U+FFFD itself, a leading U+FEFF, separators, and any other
well-formed text remain valid, exactly as before.

Ill-formed text is **refused** with a `TypeError`. It is never replaced, normalized, escaped or
reinterpreted, so no existing well-formed id, name or grant changes meaning, and no two accepted
texts share a name.

### 2. One primitive states the rule

`src/support/portable-bytes.js`, already the single home of the `TextEncoder` machinery, owns it:

- `isWellFormedText(text)`: the predicate, written as a loop because
  `String.prototype.isWellFormed` is not on every portable host;
- `requireWellFormedText(value, label)`: the refusal;
- `utf8EncodeStrict(text, label)`: the encode every identity derivation uses. It is injective over
  the text it accepts;
- `utf8DecodeStrict(bytes)`: its exact inverse. It refuses malformed bytes and keeps a leading
  U+FEFF as the character it is.

`utf8Encode` stays for content, where replacement was the existing behaviour and no identity is
derived.

### 3. Every identity derivation refuses ill-formed text

Each of these now encodes with `utf8EncodeStrict`:

- `objectResource` and `foreignRuntimeCallResource` (`src/authority/object-resource.js`);
- `smalltalkMethodPositionResource` and the selector part of the method position token;
- `commonLispDefinitionResource`;
- `projectTestEntryResource`;
- `branchObjectId`;
- the Lagrange adapter's key, collection and stream encoder (`src/backend/lagrange-schema.js`).

`objectVersionToken` and the method position token are built on `objectResource`, so they follow.

In an authorized seam the resource name is built before the demand, and the demand precedes the
first read. An ill-formed id from a caller is therefore an argument error before any demand and
any Image access.

### 4. The parsers are exact inverses

`parseObjectResource` and `parseForeignRuntimeCallResource` accept a part only if it is what the
encoder returns for the text it decodes to: canonical base64url, valid UTF-8, non-empty. Before,
they decoded with replacement, so a name the encoder never returns parsed to an id, and an id
beginning with U+FEFF parsed to a different id.

### 5. Admission refuses ill-formed ids, so none is stored

A refusal only in the encoders would let an ill-formed id be stored and then make every later
traversal that names it fail on stored data. So the same primitive is applied where an identifier
enters:

- `GraphImageService.createImage` (the Image id, before the first backend access) and `snapshot`
  (the snapshot id);
- the record constructors: `createShapeRecord`, `createObjectRecord` (`src/object/model.js`),
  `createCodeArtifactRecord`, `createLexicalEnvironmentRecord`, `createBlockRecord`
  (`src/execution/model.js`), for the record id and its Image id;
- `objectRef` and `pinnedRef` (`src/value/scalars.js`), for both parts of a reference.

Project ids, member keys and convention ids become part of a record id, so they are refused when
that record is constructed, and before that by `objectResource` in the authorized seams.

## What this establishes, and what it does not

It establishes that the authority resource names, the branch head object id, the two tokens and
the Lagrange storage keys are injective over the text they accept, and that no Image, record or
reference is admitted with an ill-formed id.

It does not establish:

- **Injectivity of the foreign-runtime target.** A string target and a record target with the
  same JSON text still share a name, and a `__proto__` key is dropped (bead
  `lagrange-images-mikv`).
- **Injectivity of `/`-joined Project ids.** `project/<id>` and `project/<id>/member/<key>` are
  built by concatenation of unrestricted ids (bead `lagrange-images-ycl8`).
- **Distinct object ids for language names.** Symbols, selectors, method and slot ids, Common
  Lisp binding ids and installer Block ids derive an object id from a name with the replacing
  encoder. The derived id is always well-formed, so nothing ill-formed is stored, but two names
  that differ by a lone surrogate would share one object. Whether the language refuses such a
  name first is not established here (bead `lagrange-images-pi05`).
- **Anything about a durable store written before this decision.** A row written under a
  lone-surrogate key is indistinguishable by primary key from the U+FFFD row. None is known to
  exist. Such a record now fails to load by its own id; it is not migrated or renamed.
- **The mock backend's raw key domain.** The mock still accepts any string as a raw key. The
  refusal is the Image service's and the Lagrange adapter's; no application path reaches the
  backend with an identifier the service has not admitted.

Common Lisp definition names are folded to upper case before naming. That is the language's rule
and names one definition; it is not a collision.

## Consequences

- A host that passed an ill-formed id now gets a `TypeError` where it got a working, colliding
  id. No migration of grants is needed: grants are in memory and are issued from resource names
  the host builds with these same functions.
- ADR 0039 decision 5 and the domain rules said ids are arbitrary non-empty text. They are now
  arbitrary non-empty **well-formed** text. ADR 0033's statement that storage keys are
  Unicode-safe holds from this decision on.
- A new capability that names a resource must encode with `utf8EncodeStrict`. ADR 0107's
  `imageResource` refuses ill-formed ids on its own and moves to the shared primitive when the two
  changes meet.

## Falsification

Each derivation and each admission point has its own witness in
`test/authority-resource-injectivity.test.js`. Replacing the strict encode by the replacing one at
any single site, or removing the check at any single admission point, turns that site's witness
red. The four bypass witnesses were red on main before the change.
