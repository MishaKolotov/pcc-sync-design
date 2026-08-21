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

  // admit / readmit with a new PCC admission id → new RA admission
  const warnings: string[] = [];
  const hasActive = existing.some(a => a.raPatientId === linkedRaPatientId && a.status === 'active');
  if (hasActive) warnings.push('patient already has an active admission — surfacing as drift for review');
  return { action: 'attach', raPatientId: linkedRaPatientId, warnings };
}
