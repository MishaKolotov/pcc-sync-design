# PointClickCare → RehabAlpha Sync — Design

Architecture challenge submission. Everything is readable in the browser in about
15 minutes, with nothing to install.

**Reading path:**

1. [DESIGN.md](DESIGN.md) — the design. If you read one thing, read §4: seven scenarios
   (existing data at cutover, field mapping, duplicates, admission conflicts, stale PCC
   data, RA-only fields, mid-admission payor changes), each one ending in a decision
   instead of an open question.
2. [Mockups](https://mishakolotov.github.io/pcc-sync-design/mockups/) — what the therapist
   sees: activation wizard, patient chart with field ownership, local override,
   admission conflict resolution. (Or open `mockups/index.html` locally.)
3. [policies/](policies/) — the three rules that make the design safe, written as pure
   TypeScript with tests: identity matching (fuzzy never auto-links), field ownership
   with expiring overrides, admission reconciliation (disputes instead of silent
   re-attachment). `cd policies && npm install && npm test` runs in seconds and needs
   no emulators.

Deliberately absent: production infrastructure. The brief asks for an architecture;
sync plumbing — queues, retries, storage layout, and how it all maps onto the existing
stack (Cloud Functions, Cloud Tasks, Firestore) — is covered in DESIGN.md §3 at the
depth a build team needs, and no deeper.
