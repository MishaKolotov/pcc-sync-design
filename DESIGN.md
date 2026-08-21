# PointClickCare → RehabAlpha Sync — Design

This document is organized around the situations that actually break EMR integrations: a facility that already has data, a therapist staring at a wrong value, two charts that might be the same person. Section 4 walks through seven of them, each with a decided answer. The three decision policies at the heart of the design are not pseudocode — they exist as pure TypeScript functions with passing tests in [`policies/`](policies/), and each scenario links to the code that enforces it. Key screens are mocked in [`mockups/`](mockups/).

## 1. Context & assumptions

RehabAlpha is a live product. A facility that turns sync on is not an empty database — its therapists have been entering patients, admissions and insurance information by hand, possibly for years. Day one is a migration and matching problem, not a provisioning problem. This single fact drives more of the design than anything else (§4.1).

Tenancy follows the contract-therapy business: a therapy company (the org, e.g. HealthPRO Heritage) works inside many facilities (e.g. Ferncrest SNF), and each facility runs its own PCC instance scoped by `orgUuid` + `facId`. Sync is configured and enabled **per facility**, because facilities go live one at a time, on different dates, with different amounts of pre-existing RehabAlpha data.

The brief says PCC is the source of truth "generally". This document defines exactly where "generally" ends:

- **Per-field ownership** (§2): every field is owned by either PCC or RehabAlpha. PCC-owned fields are written by sync and locked in the UI; RA-owned fields are never touched by sync.
- **Local overrides** (§4.5): a therapist can pin a correction over stale PCC data for a bounded time, with an audit trail.
- **RA-only data** (§4.6): everything clinical and everything PCC doesn't model belongs to the therapist, full stop.

Assumptions are called out inline where they matter. The questions that need a business answer from the client — not an architectural one — are collected in §6.

## 2. Data model & mapping

Every synced entity in RehabAlpha carries a `pccLink` block: the PCC identifiers it maps to, when it was last confirmed against PCC, and by whom (sync or a human). Linking is explicit and versioned — a chart either has a confirmed PCC identity or it doesn't; there is no "probably linked" state.

The **Owner** column is the contract with the therapist. **PCC** means sync writes the field and the UI shows a lock icon next to it; **RA** means sync never touches it and the therapist edits it freely.

Field names below follow PCC's public API conventions; the detailed EHR API reference sits behind the partner login, so exact names are to be confirmed against the PCC sandbox once credentials are issued.

### Patients

| PCC field | RehabAlpha field | Owner | Notes |
|---|---|---|---|
| `patientId` (+ `orgUuid`, `facId`) | `pccLink.patientId` | PCC | Join key. Never editable, never shown as data — it's plumbing. |
| `medicalRecordNumber` | `mrn` | PCC | The one authoritative match signal besides an existing link (§4.3). |
| `firstName` / `lastName` | `name` | PCC | Overridable via pin (§4.5) — legal name changes reach PCC slowly. |
| `birthDate` | `dateOfBirth` | PCC | |
| `gender` | `gender` | PCC | Enum map, PCC codes → RA values; unmapped codes go to review, not to a default. |
| `patientStatus` | `pccLink.status` | PCC | Current / Discharged; informs, never deletes (§4.4). |
| — | `preferredName` | RA | Therapist-editable, doesn't exist in PCC (§4.6). |
| — | therapy flags, precautions, goals, clinical documentation | RA | Never synced. Sync has no opinion about clinical content. |

### Admissions

| PCC field | RehabAlpha field | Owner | Notes |
|---|---|---|---|
| `admissionId` | `pccLink.admissionId` | PCC | Join key within a linked chart (§4.4). |
| `admissionDate` | `admittedAt` | PCC | |
| `dischargeDate` | `dischargedAt` | PCC | Absent means still admitted, not "cleared" — see merge policy (§4.6). |
| `actionType` | ADT event type | PCC | admit / readmit / transfer / update / discharge — drives the lifecycle in §3. |
| `unit` / `room` / `bed` | `location` | PCC | Display-only for therapists; changes arrive as transfer events. |
| — | therapy episode, plan of care, scheduling | RA | RA-only. A PCC admission anchors a therapy episode; it doesn't define it. |

### Coverage

| PCC field | RehabAlpha field | Owner | Notes |
|---|---|---|---|
| `payerName` | `coverage[].payerName` | PCC | |
| `payerType` | `coverage[].payerType` | PCC | Medicare A / Medicare B / Managed Care / Medicaid / Private / other — enum map, versioned. |
| `payerRank` | `coverage[].rank` | PCC | Primary / secondary / tertiary. |
| `effectiveFromDate` / `effectiveThruDate` | `coverage[].effectiveFrom` / `effectiveThru` | PCC | |
| — | authorization tracking, visit counts against auth | RA | RA-only; driven by coverage but owned by the therapy workflow. |

Coverage is stored as a **timeline**, not a current-state record. Rows are appended and closed (`effectiveThru` set), never overwritten. Payors determine covered services, treatment frequency, authorization and documentation requirements, and a patient routinely carries more than one — so "what was the coverage on the date of service" is a billing-critical query, and an overwrite model destroys the answer. §4.7 covers what happens when coverage changes mid-admission.

Mapping is **versioned configuration, not hardcode**. Enum maps and field lists drift with PCC API versions and occasionally differ per facility; the mapping config lives with org/facility settings, changes are audit-logged, and a config change never rewrites history — it applies from its effective date forward.

## 3. Sync architecture

One section on infrastructure, because the interesting decisions are elsewhere. The shape is deliberately boring:

```mermaid
flowchart LR
    PCC[PointClickCare] -- webhook --> ING["Ingest<br/>verify signature, dedupe by messageId,<br/>enqueue, ack fast"]
    ING --> Q[(Queue)]
    CRON["Scheduled reconciliation<br/>nightly census + delta sweep"] --> W
    Q --> W["Worker<br/>re-fetch entity from PCC API"]
    W --> POL["Policies<br/>matchIdentity / mergeField / reconcileAdmission"]
    POL -- clean --> RA[(RehabAlpha)]
    POL -- conflict --> RQ["Review queue"]
    RQ --> UI["Therapist / ops UI"]
    UI --> RA
```

**Webhooks are triggers, not payloads of record.** On every event the worker re-fetches the entity's current state from the PCC API and syncs that. This one decision buys a lot: a lost webhook delays a sync instead of losing data, out-of-order delivery can't apply an old state over a new one, and a replayed webhook just re-fetches the same current state. We never trust an event body to describe the world — we trust it to tell us where to look.

**Scheduled reconciliation backs up the webhooks.** A nightly census pull per facility plus a periodic delta sweep catches anything the event path missed — webhook outages, subscription gaps, entities PCC changed without firing an event. When the sweep finds drift between what RehabAlpha has and what PCC has, it is surfaced through the same policy pipeline and review queue as live events, not silently patched. Two independent paths that disagree are a signal; hiding the disagreement discards it.

**Idempotency is structural, not best-effort.** Sync-born records get deterministic ids derived from (`orgUuid`, `facId`, PCC entity id), and writes carry a content hash. Redelivering an event, re-running a sweep, or replaying a day of traffic after an incident is a no-op. This is also the first of three duplicate defenses (§4.3).

**Failures are loud.** Retry with backoff, then dead-letter, then a line on the ops dashboard with the facility name on it. Nothing fails silently, because a silent sync failure looks exactly like "the patient isn't here yet" to a therapist — and they'll re-enter the patient by hand, manufacturing the duplicate problem we spent §4.3 avoiding.

The ADT lifecycle — admit, transfer, discharge, readmit — is handled as events against admission records, with the conflict rules in §4.4.

## 4. The seven scenarios that decide whether this integration survives contact with reality

The client's feedback on previous designs listed six concrete situations. They map to §4.1–4.6 in order; §4.7 comes from the brief itself. Each scenario states the decision, the reasoning, what the therapist actually sees, and — where a policy function enforces it — the code and tests that prove the behavior.

### 4.1 The facility already has data in RehabAlpha

**Scenario.** Ferncrest SNF signs the sync agreement. Its therapists have 140 patient charts in RehabAlpha, entered by hand over two years. PCC has 168 current residents. Some are the same people under slightly different names; some exist only on one side.

**Decision.** Activation is a wizard, not a switch. Turning sync on starts a supervised matching session: the wizard pulls the PCC census, runs every resident through `matchIdentity` against the existing RA charts, and shows the result as three buckets — auto-linked, needs review, new chart. Auto-linking happens **only** on authoritative signals: a previously confirmed link, or a unique exact MRN match. Everything fuzzy — same last name and birth date, similar names — lands in a review queue where a coordinator resolves each pair with three buttons: *same person* (link), *not the same person* (keep separate, never ask again), *create new chart*. The facility goes live only when the queue hits zero. Until then, existing charts are untouched and nothing merges automatically. A dry-run mode produces the full report — every link, every conflict, every would-be write — before sync writes a single row.

**Why.** The failure mode here is not "some data is missing", it's "two years of clinical documentation got attached to the wrong person". Making a human confirm every non-obvious match costs the facility an afternoon; the alternative costs an incident report.

**What the therapist sees:** [`mockups/activation-wizard.html`](mockups/activation-wizard.html).
**Proof:** [`policies/src/match-identity.ts`](policies/src/match-identity.ts), [`policies/test/match-identity.test.ts`](policies/test/match-identity.test.ts) — including the test that a *perfect* name+DOB match without an MRN still goes to review.

### 4.2 How the data mapping works

**Scenario.** "Which PCC field ends up where, and who is allowed to change it?"

**Decision.** The field-by-field tables in §2 are the answer, and the Owner column is the load-bearing part. Every synced field is owned by exactly one system. PCC-owned fields render with a lock icon and a "from PointClickCare" note; RA-owned fields have no lock and sync never writes them. There is no third state.

Three mapping rules worth calling out. Enum translation (gender codes, payer types, ADT action types) goes through versioned maps: when PCC sends a code the map doesn't know, the record syncs with the field flagged for review rather than being dropped or defaulted — a payer type we can't classify is a billing question, not a data-entry detail. Mapping config lives per org/facility, because PCC deployments differ, and changes are audit-logged with effective dates. And a field absent from a PCC payload means "not provided", never "cleared" — the merge policy keeps the existing value (§4.6), so a partial PCC response can't blank out a chart.

**Why.** Most mapping documents describe the happy path and leave the edge behavior to whoever writes the code. The edge behavior *is* the mapping: what happens on unknown codes, missing fields, and config drift decides whether therapists trust the synced data.

**What the therapist sees:** lock icons and source notes on [`mockups/patient-chart.html`](mockups/patient-chart.html).
**Proof:** [`policies/src/merge-field.ts`](policies/src/merge-field.ts) — the absent-means-kept rule has a dedicated test.

### 4.3 Accidental duplicates

**Scenario.** The same person shows up twice — because a webhook was redelivered, because a therapist created a chart by hand before sync caught up, or because PCC itself has the resident under two ids.

**Decision.** Three layers, one per cause.

*Sync-born duplicates can't happen.* Records created by sync get deterministic ids from (`orgUuid`, `facId`, PCC id), so a redelivered event or a re-run sweep writes to the same record it wrote to last time (§3).

*Manually created duplicates are detected, never auto-merged.* When sync is about to create a chart, `matchIdentity` scores it against existing unlinked charts on name and birth date. At or above the 0.55 threshold, the pair goes to the review queue with human-readable reasons ("last name matches, date of birth matches"). The threshold gates the **queue**, not the merge — that asymmetry is the whole design. A missed duplicate is an annoyance a coordinator fixes on Tuesday; a wrong merge puts one patient's clinical record into another patient's chart, and that's a patient-safety incident.

*Duplicates inside PCC* — a patient merged on the PCC side, or a readmission under a new `patientId` — resolve through existing-link precedence: a confirmed link outranks every other signal, so the previously linked chart keeps its identity and the new PCC id lands in review instead of spawning a twin.

**What the therapist sees:** the review table in [`mockups/activation-wizard.html`](mockups/activation-wizard.html) — the same queue serves activation and steady-state.
**Proof:** [`policies/src/match-identity.ts`](policies/src/match-identity.ts) — see the test asserting an MRN matching *two* charts goes to review instead of guessing.

### 4.4 Patients match, but the admissions don't line up

**Scenario.** Betty Harmon is correctly linked between systems. But PCC says her current admission is #901, while RehabAlpha shows an active admission that was entered by hand with different dates — or worse, PCC admission #901 is somehow attached to a different RA patient.

**Decision.** Admissions attach by PCC admission id within a linked chart, and `reconcileAdmission` handles every ADT event against that invariant. The clean paths are boring: a new admit attaches a new admission, events for a known admission update it, a readmit under a new PCC id creates a new admission rather than resurrecting the discharged one. The interesting paths all **dispute** — they file a review item and touch nothing:

- The admission is attached to a *different* RA patient → dispute (`admission.patientMismatch`). Silently re-attaching would move an admission, and every therapy note hanging off it, between patients with no one watching.
- A discharge, transfer or update arrives for an admission RehabAlpha has never seen → dispute (`admission.unattributedAdtRecord`). We don't fabricate an admission just to have somewhere to put the event.
- A new admit arrives while another admission is still active → the attach goes through, but with a drift warning on the chart, because overlapping active admissions mean one of the systems is wrong about reality.

A human resolves each dispute from a side-by-side view — PCC's version of the admission history against RehabAlpha's — and picks the canonical one.

**Why.** Admission history is the spine clinical documentation hangs on. An invisible correction to the spine is worse than a visible conflict.

**What the therapist sees:** [`mockups/admission-conflict.html`](mockups/admission-conflict.html).
**Proof:** [`policies/src/reconcile-admission.ts`](policies/src/reconcile-admission.ts), [`policies/test/reconcile-admission.test.ts`](policies/test/reconcile-admission.test.ts).

### 4.5 PCC is stale and the therapist needs the chart to be right now

**Scenario.** PCC still lists the attending physician who retired last month. The therapist knows the correct value; the facility will fix PCC eventually, but the evaluation is due today, and a locked wrong field is exactly the kind of thing that makes users route around a system.

**Decision.** A local override — the therapist "pins" the corrected value on a PCC-owned field, with a required reason and an expiry (7, 14 or 30 days). While the pin holds, sync keeps writing around it: incoming PCC values for that field are recorded but don't displace the pin. The chart shows the pinned value with a badge; the facility gets flagged to fix the record in PCC, because the source of truth gets fixed **at the source**. Every pin is audit-logged — who, when, why, what PCC said at the time. On expiry, PCC wins again: if the facility fixed their record, the correct value flows in and nobody notices; if they didn't, the stale value comes back visibly and the therapist re-pins, which is itself a signal that the facility loop is broken.

Write-back to PCC is deliberately out of scope for v1. PCC's write API coverage varies by facility agreement, and pushing therapist edits into the facility's system of record is a governance conversation, not just an endpoint. The pin gives therapists a safe valve that doesn't fork the truth: RehabAlpha is right *today*, PCC is right *eventually*, and the audit trail shows the gap.

**Why the expiry.** A permanent override is a fork — two systems that disagree forever, with the disagreement aging into invisibility. The expiry forces reconvergence.

**What the therapist sees:** [`mockups/override-flow.html`](mockups/override-flow.html).
**Proof:** [`policies/src/merge-field.ts`](policies/src/merge-field.ts) — override held before expiry, PCC wins after, both tested.

### 4.6 Attributes that don't exist in PCC

**Scenario.** A therapist wants to record a preferred name, therapy precautions, discipline-specific flags — things PCC doesn't model. Can they edit them in RehabAlpha, and will sync ever clobber them?

**Decision.** This falls straight out of the ownership model in §2, which is why it needs no special machinery. RA-owned fields — preferred name, therapy flags, precautions, and the entirety of clinical documentation — are freely editable, and `mergeField` returns `kept` for them unconditionally: sync never touches an RA-owned field regardless of what PCC sends. The lock icon marks exactly the fields PCC owns; everything without a lock is the therapist's, and stays theirs.

The same policy closes the subtler hole: a PCC payload that *omits* a field means "not provided", never "cleared". A partial API response, a PCC module the facility didn't buy, an API version that dropped a field — none of these can blank out data a therapist relies on. Deleting data requires an explicit, human-visible action; it is never the side effect of a quiet payload difference.

**Why.** RehabAlpha's value to a therapist is precisely the data PCC doesn't have. If sync ever eats one preferred name or one precaution flag, therapists will stop trusting every synced field — including the correct ones — and go back to paper notes taped to the monitor.

**What the therapist sees:** the unlocked, therapist-owned section of [`mockups/patient-chart.html`](mockups/patient-chart.html).
**Proof:** [`policies/src/merge-field.ts`](policies/src/merge-field.ts) — RA-owned `kept` and absent-means-kept, both tested.

### 4.7 Coverage changes mid-admission

**Scenario.** From the brief: "a patient may have multiple payors, and their coverage may change during an admission." Betty comes in under Medicare Part A; on day 21 she transitions to a Managed Care plan. Covered services, treatment frequency, authorization requirements and documentation rules all just changed — mid-episode.

**Decision.** Two parts, one for the data and one for the humans.

The data: coverage is the timeline from §2. A payer change appends a new row and closes the old one with its `effectiveThru` date — nothing is overwritten. Billing can always answer "who was the payer on the date of this treatment", including for corrections that arrive late: PCC sometimes backdates a coverage change, and the timeline absorbs a backdated row where a current-state model would silently rewrite the past.

The humans: a payer change is an **event**, not a field update. When the primary payer changes on a chart with an active admission, the therapists on that case see a banner: the payer changed as of *date*, authorization, treatment frequency and documentation requirements may have changed, review the plan. The banner is dismissible per user but recorded — who saw it and when — because "the payer changed and nobody adjusted the plan" is one of the most expensive silent failures in contract therapy: the treatment happens, then doesn't get reimbursed.

**Why.** A coverage change that only updates a field is technically synced and practically invisible. The sync's job is to make the *consequence* land on the person who has to act on it.

**What the therapist sees:** the coverage timeline and payer-change banner on [`mockups/patient-chart.html`](mockups/patient-chart.html).

## 5. Rollout & operations

Sync ships behind a **per-facility feature flag**, and every facility starts in **dry-run**: ingest and reconciliation run at full speed, policies evaluate everything, and the output is a report of would-be changes — zero writes. Dry-run is how we validate the mapping config against a real facility's data before anyone commits to it, and it's the artifact we walk through with the facility before cutover.

Cutover, per facility: enable ingest → run the activation wizard (§4.1) → work the review queue to zero → go live. For the first week, the facility's coordinator gets a daily reconciliation report — what synced, what disputed, what's pinned — because the first week is when mapping surprises and PCC data-quality issues surface, and we want them surfacing into a report someone reads, not into a therapist's chart.

Steady-state health is four numbers per facility on the ops dashboard: events processed, disputes open, overrides active, and time since the last successful census sweep. Alert thresholds hang off the last two — a growing pile of active overrides means a facility isn't fixing its PCC records, and a stale census sweep means we're flying on webhooks alone. The operating principle from §3 applies here: a sync that fails must fail loudly to an operator, not quietly to a therapist.

On HIPAA: access follows minimum-necessary — ops sees sync health and dispute counts, not chart contents; clinical data stays inside the therapist-facing product. Every write carries its source (`pcc`, `therapist`, or `override`) in a full audit trail, which is the same machinery the pin flow (§4.5) and the review queue already require. Logs and metrics carry entity ids, never PHI. A BAA with PointClickCare is assumed as part of the partnership agreement.

## 6. Questions for the client

The architectural decisions above are made, not deferred. What remains are questions where the answer is a business call:

1. **Contract end.** When a facility ends its PCC relationship (or the therapy company loses the contract), does the facility's data freeze in place as read-only history, or does the client need a full export path? Both are buildable; they serve different commercial postures.
2. **Census visibility.** Should a therapy company see PCC census data for facilities where it isn't yet contracted — useful for planning and sales — or is that scoped out for privacy and partnership-agreement reasons?
3. **Override expiry defaults.** The pin offers 7/14/30 days (§4.5). Which default matches how quickly facilities actually correct their PCC records? This is a knob we'd rather set from the client's operational experience than from a guess.
4. **Write-back to PCC.** Is a v2 that pushes therapist corrections back into PCC commercially interesting, or does the pin-plus-facility-fixes-PCC loop cover the real workflow? The answer changes the partnership conversation with PointClickCare, so it's worth deciding early even though it ships late.
