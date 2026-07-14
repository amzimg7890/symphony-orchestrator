# Make Work Packages the agent execution boundary

Decision status: Accepted

Delivery status: Partially implemented — bounded local/SSH Repository Contract loading, in-process retry pinning, controller-local restart pinning, deterministic Work Package v1 compilation, and full-package projection through the Codex Adapter are implemented; durable Task Contracts, cross-controller reconstruction, Capability Pack resolution, Runtime Profiles, and runtime failover remain pending.

Hermes will orchestrate repository-change Tasks through immutable, content-addressed Work Package v1 objects rather than Runtime-specific prompts. Each Work Package is compiled from an authorized Task Contract, a repository-owned `.hermes/repository.yaml`, pinned Capability Packs, policy, Verifiers, and the durable Task Record; Runtime Adapters match published Runtime Profiles and may fail over between compatible Codex, Claude, or other Agent Runtimes. This keeps GitHub, the repository, and the Capability Registry as durable truth, makes Workers disposable, and lets Completion Contracts rather than model self-reports decide when a Task is Done.
