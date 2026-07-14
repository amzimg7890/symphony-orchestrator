# Derive four Task views from durable facts

Decision status: Accepted

Delivery status: Not implemented

Hermes will show only Working, Needs you, Done, and Canceled, deriving them from the open or closed issue, a pending Hermes Question, the Completion Contract, and GitHub merge facts rather than persisting a workflow state machine. Queueing, execution, retries, verification, review, and merge wait remain observable events or details under Working; this sacrifices fine-grained top-level status labels to keep the user model stable and prevent execution steps from becoming handoff states.
