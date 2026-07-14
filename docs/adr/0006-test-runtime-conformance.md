# Test Runtime conformance rather than trusting declarations

Decision status: Accepted

Delivery status: Not implemented

Hermes will select an Agent Runtime only when the specific Runtime Adapter, Runtime Profile, and execution environment have passed a versioned conformance suite for the required Work Package protocol and capabilities. A profile remains useful for discovery, but model names and self-declared support are insufficient; automated parsing, permission, tool, checkpoint, report, cancellation, and cold-resume tests add certification work in exchange for making automatic Runtime substitution an enforceable property.
