# Keep Task lifecycle authority in Hermes

Decision status: Accepted

Delivery status: Not implemented

Hermes, rather than the Worker, will own Task eligibility, contract and dispatch records, questions, completion evaluation, merge, closure, and Done. Workers may inspect and modify code, run Verifiers, and use a Task-scoped Repository Change Capability to checkpoint and update the predetermined branch and pull request, but they receive no general `gh` authority; this requires more deterministic control-plane integration in exchange for least privilege, enforceable contracts, and portable behavior across Agent Runtimes.
