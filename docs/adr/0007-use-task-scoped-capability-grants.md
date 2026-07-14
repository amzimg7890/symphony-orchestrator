# Use Task-scoped Capability Grants instead of ambient credentials

Decision status: Accepted

Delivery status: Not implemented

Workers will receive opaque, short-lived Capability Grants constrained by Task, target, operation, and expiry rather than inherited host credentials or general GitHub tokens. A trusted Capability Gateway retains secrets, enforces every operation, and records audit evidence; exceptional CLI subprocesses may receive an ephemeral least-privilege credential, adding gateway and grant lifecycle machinery in exchange for preventing one Runtime or prompt injection from escaping its Work Package authority.
