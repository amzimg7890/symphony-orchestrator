# Make manual verification explicit before dispatch

Decision status: Accepted

Delivery status: Not implemented

Completion Contracts will use deterministic Verifiers by default, and any subjective acceptance criterion must be converted into a Manual Verifier naming the Authorized Responder, artifact, and precise decision before Dispatch Readiness can pass. Hermes will not discover an implicit review requirement after implementation or allow a Worker to satisfy it itself; this may pause genuinely subjective Tasks once, but preserves autonomous completion for ordinary work and prevents vague human approval from becoming a hidden default stage.
