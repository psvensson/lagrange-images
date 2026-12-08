# ADR 0100: Application-driven distributed image worlds

Status: accepted

## Context

ADR 0085 chose progressive native import as the primary language-convergence path.
Its M1-M5 witnesses and later native language, artifact, Project, history, debugging
and authorization work now supply a sufficiently broad substrate. ADR 0092 identifies
the logical object residency, placement and remote-resolution owners, with the real
Lagrange shared-server Life witness still outstanding. Adapter restart and peer-backend
placement proofs are not proof of actual Lagrange cluster execution or recovery.

The owner-approved strategic direction is recorded in [the roadmap](../roadmap.md).
Adding languages and facilities merely to demonstrate breadth is no longer the
overall development objective. The unresolved real Core interaction is the critical
path; independently authored Life remains a compatibility regression witness.

## Decision

### 1. Applications, not horizontal capability accumulation, set priorities

The next forcing application is a small, headless versioned decision workload:
deterministic eligibility/allocation with a cross-record constraint, observable state
changes, a pinned case corpus and independently checkable answers. Use an ordinary
Project, graph objects, artifacts and existing language execution. Larger datasets
may remain in Core tables accessed through explicit authorized interfaces. Do not
invent a decision-specific backend record kind or require every row to be an object.

The first useful journey is install -> evaluate -> inspect -> propose a candidate
rule revision -> test over the same pinned corpus -> compare -> approve -> activate
-> recover. The single-candidate local path can be explored independently of the
real-Core proof, but remote/production claims wait for that proof. A synthetic corpus
is engineering evidence, not customer validation or approval of a commercial product.
Compare against an ordinary Core-only implementation before making Images
performance or economic claims.

### 2. Preserve established architectural decisions

ADR 0085 remains accepted: it governs language convergence and native import, not the
overall allocation of development effort. Keep the unchanged Life and other real
ecosystem witnesses. Native import remains explicit, without silent foreign fallback.
ADR 0099's implemented Common Lisp subset remains supported. Broaden language,
compiler and runtime work under a named application or compatibility witness.

ADR 0092 remains accepted. Images owns logical graph identity/residency/placement
intent and resolution semantics; Core owns physical routing, replication, consensus,
distributed invocation, service admission and lifecycle. Use the existing public
Core host capabilities. No second router, scheduler, retry classifier or transport.
Do not turn every message send into a remote invocation.

ADRs 0073-0076 retain the distinction between Project release and target
installation. Installation and upgrade of graph material do not imply service
deployment or live activation. A reusable Images engine consuming Core deployment
is a design target; its precise cross-repository interaction owner and public
contract must be decided before implementation.

### 3. Shared semantic operations, separate responsibilities

Images owns the canonical semantic read, discovery, version-aware mutation,
activation inspection and Project/history operations. Object Environment owns
human presentation and commands (ADR 0058); Lagrange AI remains a peer service
for model/agent integration, including its MCP adapter. Agents and human clients
use the same authorized semantics; no agent-specific duplicate graph, authority,
runtime or version store. Authorization is transient execution context; a ref,
release or observed revision grants nothing. Default agent work is read-only or
isolated candidate work. Publication is an independently authorized operation.

Live evolution must specify revision binding for in-flight calls, migration
compatibility, failure behavior and explicit rollback limits. Graph history does
not replay arbitrary effects; WASM resumption is not durable recovery. A safe
quiescent transition is preferable to a purported online transition with mixed
incompatible versions. These are acceptance requirements, not newly adopted APIs.

### 4. Order and evidence

First reconcile the existing M6 shared-server acceptance, using a bounded
cause-discriminating public operation or phase profile before the original Life
witness; retain original budgets, source identities and assertions. Then prove
actual Core-backed restart and independently routed multi-host execution/recovery.
The current known held candidate #324 reached both runtime attachments and then
timed out during Life installation; #316 and #321 retain different historical
failures. Do not merge or retry them simply because the roadmap changed.

A small decision oracle, a deployment contract investigation and a read-only
semantic consumer may progress while the real Core lane is being repaired.
Freeze inputs, output oracle, baseline and measurement scope before optimizing.
Prove authorized candidate changes and safe publication before adding collaboration
and self-use. Any upstream defect is a separate Core-owned task, not authorization
for Images to qualify or modify Core without its own process.

Record exact sources, dependency, topology, configuration, workload and receipt.
Mock, SQLite adapter, shared real server, published package, modeled host and
physical multi-host witnesses remain distinct. The road from a passing local
oracle to a real distributed application must not skip the intermediate gates.

## Ownership and operational consequences

No subsystem or interaction ownership changes are made by this decision. Use
[the ownership registry](../ownership.md) and amend it before introducing a
new boundary. In particular, a deployment or MCP interaction cannot be jointly
owned by its two endpoints. Beads retains the only authoritative active work
graph (ADR 0059). Reconcile the existing M6 epic and failure dependencies before
creating further work; reuse existing Beads, link discoveries and preserve
historical receipts. A PR or roadmap is not a second task tracker.

Keep heavy development and verification on the existing lab executor, with
machine reservation, thermal and whole-process resource limits. Hosted exact-head
CI remains the merge authority. A connector-only session without lab or Beads
access may prepare strategic documents and lightweight independent diagnostic
prototypes, but cannot claim live work-graph synchronization, real integration
or lab execution.

## Alternatives and revisit conditions

- Further broad language/runtime support: defer unless a real application,
  imported consumer or measured bottleneck falsifies the current substrate.
- A general agent host or IDE inside Images: reject; reuse peer AI and Object
  Environment boundaries. Revisit only a concrete missing semantic operation.
- Automatic remote sends or a parallel deployment system: reject under ADR 0092.
  Revisit placement granularity only when a real measured workload demands it.
- Rewriting Life into a bespoke benchmark: reject; preserve the unchanged
  compatibility oracle and use a separate decision application.
- Commercial decision product commitment: defer until customer/use-case evidence.
  Change the forcing application explicitly if another workload provides more
  credible pressure on the same core capabilities.

This is an accepted direction, not a claim that the distributed application,
deployment, agent workflow or live activation contract has been implemented.
