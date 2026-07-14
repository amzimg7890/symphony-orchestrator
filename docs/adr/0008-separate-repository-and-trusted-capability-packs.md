# Separate repository knowledge from trusted privileged capabilities

Decision status: Accepted

Delivery status: Not implemented

Repositories may publish Repository Packs containing guidance, context references, and sandboxed Verifiers, but capabilities that perform privileged external writes must come from immutable, signed Trusted Capability Packs published by an allowed identity and implemented through a Capability Gateway. Repository Contracts pin every pack version and digest, and upgrades arrive through reviewed contract changes rather than active-task auto-update; this limits repository self-service in exchange for preventing untrusted code or instructions from granting themselves authority.
