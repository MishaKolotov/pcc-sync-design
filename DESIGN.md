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
