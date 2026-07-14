# Symphony Task Execution

> **Delivery status:** This glossary and `docs/adr/` describe the accepted target architecture. The first transport slice—Repository Contract → immutable Work Package v1 → Codex Adapter—is implemented; runtime portability and the remaining contracts and protocols have not been delivered.

This context defines the language used for portable execution of a tracked repository change from submission to completion.

## Language

**Authorized Requester**:
A configured platform user who may submit a new Task through Hermes.
_Avoid_: Any channel member, repository reader

**Task**:
A single user request tracked by one GitHub issue and delivered through one branch and one pull request until Done.
_Avoid_: Intake, job, stage request, epic, multi-PR initiative, external business operation

**Task Contract**:
The structured, evidence-grounded statement of one Task's objective, acceptance criteria, constraints, and non-goals, generated from its request and Repository Contract.
_Avoid_: User prompt, issue prose, implementation plan

**Task Contract Revision**:
An immutable, ordered version of a Task Contract produced when authorized input changes its meaning.
_Avoid_: Edited instruction, arbitrary issue comment, Work Package revision

**Task Record**:
The durable GitHub and repository state from which any Compatible Agent Runtime can reconstruct a Task, including its contract, authorized decisions, Dispatch Records, branch, pull request, and verification evidence.
_Avoid_: Worker memory, private transcript, local workspace cache

**Authorized Responder**:
A task submitter or configured Hermes owner or administrator who may answer a pending question or request a Task Contract revision.
_Avoid_: Any channel member, GitHub commenter, approver

**Origin Conversation**:
The Hermes conversation in which a task was submitted and through which later questions and outcomes return.
_Avoid_: Source channel, callback thread, notification target

**Repository Binding**:
The configured one-to-one association between an Origin Conversation and the GitHub repository in which its Tasks run.
_Avoid_: Repository named in task text, runtime repo selection

**Hermes Question**:
The single concrete question recorded on a Paused task whose answer can resume execution.
_Avoid_: Handoff, status payload, multi-question checklist

**Work Package**:
An immutable, content-addressed, agent-neutral bundle dispatched for one Task containing its intent, pinned context and capabilities, policies, completion checks, and resume evidence.
_Avoid_: Mutable prompt, issue body, workflow state, handoff payload

**Repository Contract**:
The versioned declaration owned by a target repository that names the context, capabilities, policies, and completion checks required for its Tasks.
_Avoid_: Agent prompt, central Hermes workflow, duplicated issue instructions

**Instruction Authority**:
The precedence that permits platform policy, then the Repository Contract, then a Task Contract derived from Authorized Requester or Responder input to constrain execution. Capability Pack guidance cannot alter scope or permissions, and other content is untrusted data unless an authority explicitly adopts it.
_Avoid_: Worker judgment, arbitrary issue comment, prompt order

**Capability Pack**:
A versioned reusable bundle that may combine domain guidance, structured tools or resources, and deterministic Verifiers. Its Capability Manifest declares how Compatible Agent Runtimes may use it.
_Avoid_: Prompt snippet, shell recipe, repository-specific policy

**Repository Pack**:
A repository-owned Capability Pack limited to versioned guidance, context references, sandboxed Verifiers, and declarations of required external capabilities.
_Avoid_: Privileged tool provider, self-issued permission, ambient credential

**Trusted Capability Pack**:
A signed, immutable Capability Pack from an allowed publisher whose structured operations may be backed by a Capability Gateway and requested through Capability Grants.
_Avoid_: Unsigned plugin, floating version, arbitrary repository script

**Capability Manifest**:
The declaration that identifies one Capability Pack and its contents, dependencies, permission scopes, version, and Agent Runtime requirements.
_Avoid_: Package readme, system prompt, runtime-specific configuration

**Capability Registry**:
The trusted source of immutable Capability Packs addressable by identity, version, and digest.
_Avoid_: Prompt library, mutable documentation site, Runtime installation

**Repository Change Capability**:
The Task-scoped structured capability through which a Worker checkpoints commits, pushes the deterministic branch, and updates its single pull request without general GitHub authority.
_Avoid_: Raw gh access, personal token, repository-wide write permission

**Capability Grant**:
A short-lived authorization for named operations of one capability, constrained to one Task and its permitted targets and presented to a Worker as an opaque handle.
_Avoid_: Ambient credential, token in prompt, repository-wide permission

**Capability Gateway**:
The trusted boundary that holds external credentials, validates Capability Grants, executes capability operations, and records their audit evidence.
_Avoid_: Worker environment, Capability Pack, credential copied into a tool call

**Verifier**:
A deterministic check named by a Task Contract or Capability Pack that produces evidence for one acceptance criterion.
_Avoid_: Model self-assessment, prose status, unverified claim

**Manual Verifier**:
A Completion Contract check declared before dispatch that assigns one otherwise subjective criterion, a concrete artifact, and a precise question to a named Authorized Responder.
_Avoid_: Implicit pull request review, late approval request, unscoped thumbs-up

**Completion Contract**:
The resolved set of Task acceptance criteria and Repository Contract checks that must have valid Completion Evidence before the Task can become Done.
_Avoid_: Worker checklist, progress status, pull request description

**Completion Evidence**:
The durable output of a Verifier that proves one Completion Contract requirement for a specific Work Package and repository revision.
_Avoid_: Worker claim, unscoped test log, conversational summary

**Agent Runtime**:
An execution engine, such as Codex or Claude, that can run a Task through a Runtime Adapter.
_Avoid_: Worker, model, Hermes

**Compatible Agent Runtime**:
An Agent Runtime that can consume Work Package v1, access every required capability, honor its policies, and return completion evidence or one Hermes Question.
_Avoid_: Any chat model, nominally supported model

**Runtime Adapter**:
The boundary that presents a Work Package to one Agent Runtime and normalizes its completion evidence or Hermes Question.
_Avoid_: Worker, runner switch, agent-specific workflow

**Runtime Profile**:
The versioned declaration published by a Runtime Adapter of its supported Work Package versions, capability transports, execution environments, and permission modes.
_Avoid_: Model marketing, Task preference, hard-coded runner choice

**Runtime Conformance**:
The verified qualification of one Runtime Adapter, Runtime Profile, and execution environment against a versioned Work Package protocol and its required capabilities.
_Avoid_: Model name, self-declared support, manual smoke test

**Runtime Affinity**:
The non-binding preference to reuse a Task's current Agent Runtime while it remains healthy; it never prevents failover to another Compatible Agent Runtime.
_Avoid_: Task ownership, permanent assignment, runtime-specific state

**Dispatch Record**:
The durable, compact record of one Work Package digest, its pinned input revisions, the selected Runtime Profile, and its dispatch time.
_Avoid_: Full Work Package copy, Worker transcript, progress status

**Dispatch Readiness**:
The deterministic qualification that a complete Work Package has valid contracts, pinned capabilities, permitted grants, compatible Runtime capacity, a consistent target, and a verified digest before any Worker starts.
_Avoid_: Preparing state, Worker planning, optimistic dispatch

**Lifecycle Authority**:
The exclusive Hermes authority over Task eligibility, questions, dispatch, Completion Contract evaluation, merge, closure, and Done.
_Avoid_: Worker-managed labels, Runtime self-completion, prompt-driven lifecycle

**Worker Report**:
The single normalized response from one Worker turn containing its Work Package digest, optional Checkpoint, Completion Evidence, at most one Hermes Question, and non-authoritative diagnostics.
_Avoid_: Workflow status, handoff payload, Worker transcript

**Checkpoint**:
The durable repository revision and pull request reference produced through the Repository Change Capability from which another Worker can resume.
_Avoid_: Local workspace, progress percentage, private session state

**Worker**:
A temporary, disposable execution instance created by one Compatible Agent Runtime for one Task; its private session and local workspace are optional caches.
_Avoid_: Agent Runtime, Codex, durable task owner

**Execution Step**:
A non-durable activity performed while completing a task; planning, implementation, testing, and review are execution steps.
_Avoid_: Stage, workflow state, handoff state

**Working**:
An open Task with no unanswered Hermes Question; queueing, execution, retry, verification, and merge wait are details of this single view.
_Avoid_: Created, Queued, Running, Testing, Reviewing, Retrying, or Merging as states

**Paused**:
A Task shown to the user as Needs you: it remains open but is not eligible for execution until an Authorized Responder addresses one Hermes Question about a missing decision, permission, required split, capability, or exhausted retry budget.
_Avoid_: Blocked stage, failed, done

**Canceled**:
A task intentionally ended by an Authorized Responder without satisfying Done.
_Avoid_: Done, Paused, failed

**Done**:
A Task whose Completion Contract is satisfied, whose pull request has met the repository's GitHub rules and been merged, and whose linked issue is closed as completed.
_Avoid_: Ready for review, checks passed, implementation complete
