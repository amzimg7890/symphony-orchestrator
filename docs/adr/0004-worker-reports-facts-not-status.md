# Have Workers report facts rather than workflow status

Decision status: Accepted

Delivery status: Not implemented

Every Runtime Adapter will return one versioned Worker Report containing the Work Package digest, an optional Checkpoint, Completion Evidence, at most one Hermes Question, and non-authoritative diagnostics. Workers will not emit stages, progress states, or next-step handoffs; Hermes derives the next action from durable facts, trading agent-directed workflow narration for a smaller portable protocol and preventing Runtime-specific state machines from reappearing.
