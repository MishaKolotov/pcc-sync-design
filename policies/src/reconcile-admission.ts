import type { PccAdmissionEvent, RaAdmission, ReconcileOutcome } from './types';

/**
 * Attach/update/dispute logic for PCC ADT events against a linked RA chart.
 * The rule that matters most: when PCC and RehabAlpha disagree about which
 * patient an admission belongs to, we never silently re-attach — a human
 * resolves it from the review queue.
 */
export function reconcileAdmission(
  event: PccAdmissionEvent,
  linkedRaPatientId: string | undefined,
  existing: RaAdmission[],
): ReconcileOutcome {
  if (!linkedRaPatientId) {
    return {
      action: 'dispute',
      code: 'admission.unlinkedPatient',
      warnings: ['ADT event for a PCC patient with no confirmed RehabAlpha chart — resolve identity first'],
    };
  }

  // Runtime guard: an event that lost its admission id at a cast boundary must
  // not join to manual admissions, whose pccAdmissionId is legitimately absent.
  if (event.pccAdmissionId == null) {
    return {
      action: 'dispute',
      code: 'admission.unattributedAdtRecord',
      warnings: [`${event.type} event arrived without a PCC admission id — cannot be attributed`],
    };
  }

  // Collect ALL records carrying this PCC admission id: with corrupted data one
  // id can sit on two patients, and the outcome must not depend on array order.
  const matches = existing.filter(a => a.pccAdmissionId != null && a.pccAdmissionId === event.pccAdmissionId);
  const foreign = matches.find(a => a.raPatientId !== linkedRaPatientId);
  if (foreign) {
    return {
      action: 'dispute',
      code: 'admission.patientMismatch',
      warnings: [
        `PCC admission ${event.pccAdmissionId} is attached to a different RehabAlpha patient (${foreign.raPatientId}) — not re-attaching automatically`,
      ],
    };
  }

  const match = matches[0];
  if (match) {
    const warnings: string[] = [];
    if (matches.length > 1) {
      warnings.push('more than one admission record carries this PCC admission id — data needs cleanup');
    }
    // ANY event landing on a closed admission is the same anomaly signal:
    // events for a stay RehabAlpha believes is over.
    if (match.status === 'discharged') {
      warnings.push(`${event.type} event for an already-discharged admission — possible out-of-order delivery or id reuse`);
    }
    return { action: 'update', raAdmissionId: match.raAdmissionId, warnings };
  }

  // Only admit/readmit may create a new admission. Everything else — including
  // event types this policy has never seen (a future PCC actionType crossing a
  // cast boundary) — disputes instead of fabricating an admission, per the
  // unknown-code rule in DESIGN.md §4.2.
  if (event.type !== 'admit' && event.type !== 'readmit') {
    return {
      action: 'dispute',
      code: 'admission.unattributedAdtRecord',
      warnings: [`${event.type} event references PCC admission ${event.pccAdmissionId} that RehabAlpha has never seen`],
    };
  }

  // admit / readmit with a new PCC admission id → new RA admission.
  // Any other active admission in the provided set — on this chart, or a manual
  // one on a suspected duplicate chart — is drift the therapist has to see.
  const warnings: string[] = [];
  if (existing.some(a => a.status === 'active')) {
    warnings.push('another active admission exists — possibly the same stay entered by hand; surfacing as drift for review');
  }
  return { action: 'attach', raPatientId: linkedRaPatientId, warnings };
}
