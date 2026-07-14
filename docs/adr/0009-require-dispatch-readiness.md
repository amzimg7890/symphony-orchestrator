# Require Dispatch Readiness before starting a Worker

Decision status: Accepted

Delivery status: Not implemented

Hermes will create a Dispatch Record and start a Worker only after the prospective Work Package has complete and verifiable task inputs, trusted pinned contracts and capabilities, permitted grants, a conformant Runtime, a consistent repository target, and a valid digest. Transient capacity or network conditions remain Working and retry automatically, while structural gaps produce one Hermes Question for the appropriate Authorized Responder; this adds compilation latency but prevents expensive agents from receiving ambiguous, unauthorized, or impossible work.
