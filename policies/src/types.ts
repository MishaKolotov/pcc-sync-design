export type IsoDate = string;     // YYYY-MM-DD
export type IsoDateTime = string; // ISO 8601 UTC ("Z") — compare via Date.parse, not string order

// ---------------- Identity matching ----------------

export interface PccPatientRef {
  orgUuid: string;
  facId: number;
  patientId: number;
  medicalRecordNumber?: string;
  firstName: string;
  lastName: string;
  birthDate?: IsoDate;
}

export interface RaPatientCandidate {
  raPatientId: string;
  /** Facility scoping — MRNs and PCC patient ids are only unique within
   * (orgUuid, facId); the policy filters out candidates from any other
   * facility rather than trusting the caller's query. */
  orgUuid: string;
  facId: number;
  /** Set when this RA chart was previously linked to a PCC identity. */
  linkedPccPatientId?: number;
  /** PCC patient ids a human has marked "not the same person" for this chart.
   * Remembered so the nightly sweep doesn't re-enqueue rejected pairs. */
  rejectedPccPatientIds?: number[];
  medicalRecordNumber?: string;
  firstName: string;
  lastName: string;
  birthDate?: IsoDate;
}

export interface ScoredCandidate {
  raPatientId: string;
  score: number;     // 0..1
  reasons: string[]; // human-readable signals, shown in the review queue UI
}

export type MatchDecision =
  | { kind: 'auto-link'; raPatientId: string; signal: 'existing-link' | 'exact-mrn' }
  | { kind: 'review'; candidates: ScoredCandidate[] }
  | { kind: 'create' };

// ---------------- Field ownership / merge ----------------

export interface FieldDef {
  path: string; // e.g. 'demographics.birthDate'
  owner: 'pcc' | 'ra';
}

export interface FieldOverride {
  value: unknown;
  reason: string;
  pinnedBy: string; // RA user id
  pinnedAt: IsoDateTime;
  expiresAt: IsoDateTime;
}

export type MergeOutcome =
  | { value: unknown; source: 'pcc'; action: 'applied' }
  | { value: unknown; source: 'ra'; action: 'kept' }
  | { value: unknown; source: 'override'; action: 'override-held' }
  | { value: unknown; source: 'pcc'; action: 'override-expired' }
  /** Pin expired while PCC no longer provides the field: the pinned value
   * stays, flagged — so the badge and expiry notification survive instead of
   * the correction quietly becoming an ordinary chart value. */
  | { value: unknown; source: 'ra'; action: 'override-expired-unresolved' };

// ---------------- Admission reconciliation ----------------

export type AdtEventType = 'admit' | 'readmit' | 'transfer' | 'update' | 'discharge';

export interface PccAdmissionEvent {
  /** Travels with the event for audit/logging; reconciliation keys on
   * pccAdmissionId — patient identity is resolved upstream by matchIdentity. */
  pccPatientId: number;
  pccAdmissionId: number;
  type: AdtEventType;
  /** Event time from PCC, kept for audit; ordering safety comes from the
   * re-fetch-current-state pattern (DESIGN.md §3), not from this field. */
  effectiveAt: IsoDateTime;
}

export interface RaAdmission {
  raAdmissionId: string;
  raPatientId: string;
  pccAdmissionId?: number;
  status: 'active' | 'discharged';
}

export type DisputeCode =
  | 'admission.unlinkedPatient'
  | 'admission.patientMismatch'
  | 'admission.unattributedAdtRecord';

export type ReconcileOutcome =
  | { action: 'attach'; raPatientId: string; warnings: string[] }
  | { action: 'update'; raAdmissionId: string; warnings: string[] }
  | { action: 'dispute'; code: DisputeCode; warnings: string[] };
