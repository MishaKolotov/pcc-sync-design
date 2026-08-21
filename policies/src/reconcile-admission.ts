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

  // Collect ALL records carrying this PCC admission id: with corrupted data one
  // id can sit on two patients, and the outcome must not depend on array order.
  const matches = existing.filter(a => a.pccAdmissionId === event.pccAdmissionId);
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
    if ((event.type === 'admit' || event.type === 'readmit') && match.status === 'discharged') {
      warnings.push('admit/readmit event for an already-discharged admission — possible out-of-order delivery or a readmission reusing the old id');
    }
    return { action: 'update', raAdmissionId: match.raAdmissionId, warnings };
  }

  if (event.type === 'discharge' || event.type === 'update' || event.type === 'transfer') {
    return {
      action: 'dispute',
      code: 'admission.unattributedAdtRecord',
      warnings: [`${event.type} event references PCC admission ${event.pccAdmissionId} that RehabAlpha has never seen`],
    };
  }

  // admit / readmit with a new PCC admission id → new RA admission.
  // Any other active admission in the provided set — on this chart, or a manual one
  // on a suspected duplicate chart — is drift the therapist has to see.
  const warnings: string[] = [];
  const hasActive = existing.some(a => a.status === 'active');
  if (hasActive) {
    warnings.push('another active admission exists — possibly the same stay entered by hand; surfacing as drift for review');
  }
  return { action: 'attach', raPatientId: linkedRaPatientId, warnings };
}
