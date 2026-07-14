# Keep Task Contract revisions append-only

Decision status: Accepted

Delivery status: Not implemented

Hermes will preserve the original issue body and publish every Task Contract Revision as a new bot-authored, machine-readable issue comment with an ordered revision and digest. Authorized replies are inputs to the next revision rather than direct Worker instructions, and Dispatch Records reference one exact revision; this adds small timeline noise in exchange for preserving user intent, preventing silent contract edits, and making recovery and audit independent of Hermes storage.
