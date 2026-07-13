# Symphony Task Execution

This context defines the language used for taking a tracked task from submission to completion.

## Language

**Authorized Requester**:
A configured platform user who may submit a new Task through Hermes.
_Avoid_: Any channel member, repository reader

**Task**:
A single user request tracked by one GitHub issue and delivered through one branch and one pull request until Done.
_Avoid_: Intake, job, stage request, epic, multi-PR initiative

**Authorized Responder**:
The task submitter or a configured Hermes owner or administrator who may answer a pending question and resume the task.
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

**Execution Step**:
A non-durable activity performed while completing a task; planning, implementation, testing, and review are execution steps.
_Avoid_: Stage, workflow state, handoff state

**Paused**:
An open task that is not eligible for execution until an Authorized Responder addresses a missing decision, permission, required split, or exhausted retry budget.
_Avoid_: Blocked stage, failed, done

**Canceled**:
A task intentionally ended by an Authorized Responder without satisfying Done.
_Avoid_: Done, Paused, failed

**Done**:
A task whose pull request has satisfied the repository's GitHub rules, been merged, and closed its linked issue as completed.
_Avoid_: Ready for review, checks passed, implementation complete
