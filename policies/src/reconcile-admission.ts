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

  const match = existing.find(a => a.pccAdmissionId === event.pccAdmissionId);

  if (match) {
    if (match.raPatientId !== linkedRaPatientId) {
      return {
        action: 'dispute',
        code: 'admission.patientMismatch',
        warnings: [
          `PCC admission ${event.pccAdmissionId} is attached to a different RehabAlpha patient (${match.raPatientId}) — not re-attaching automatically`,
        ],
      };
    }
    const warnings: string[] = [];
    if (event.type === 'admit' && match.status === 'discharged') {
      warnings.push('admit event for an already-discharged admission — possible out-of-order delivery');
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
