import type { MatchDecision, PccPatientRef, RaPatientCandidate, ScoredCandidate } from './types';

export const REVIEW_THRESHOLD = 0.55;

const normalize = (s: string | undefined): string => {
  const base = (s ?? '').toLowerCase().normalize('NFKD');
  const latin = base.replace(/[^a-z]/g, '');
  // Non-Latin names would strip to '' and never score — fall back to the
  // case-folded original so identical names still reach the review queue.
  return latin || base.trim();
};

/**
 * MRNs arrive dirty. Trim + uppercase, then reject values that cannot identify
 * one person: too short, no digit, a single repeated character ('000000',
 * 'XXXXXX'), or digits that are all zeros — the common "no MRN yet"
 * placeholders. A shared placeholder must never auto-link two different
 * people. Invalid MRN → undefined, and the patient falls through to
 * demographic scoring as if no MRN was provided.
 */
const validMrn = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined;
  const mrn = raw.trim().toUpperCase();
  if (mrn.length < 3 || !/\d/.test(mrn)) return undefined;
  if (/^(.)\1+$/.test(mrn)) return undefined;
  if (!/[1-9]/.test(mrn.replace(/[^0-9]/g, ''))) return undefined;
  return mrn;
};

// `!= null` on purpose: a runtime null (the natural DB/JSON encoding of
// "not linked") must not read as "linked to another record".
const isLinked = (c: RaPatientCandidate): boolean => c.linkedPccPatientId != null;

const isRejected = (pcc: PccPatientRef, c: RaPatientCandidate): boolean =>
  (c.rejectedPccPatientIds ?? []).includes(pcc.patientId);

const review = (candidates: ScoredCandidate[]): MatchDecision => ({ kind: 'review', candidates });

const mrnReview = (
  matches: RaPatientCandidate[],
  reasonFor: (c: RaPatientCandidate) => string,
): MatchDecision =>
  review(matches.map(c => ({ raPatientId: c.raPatientId, score: 1, reasons: [reasonFor(c)] })));

/**
 * Decide how an incoming PCC patient maps onto existing RehabAlpha charts.
 * Fuzzy similarity NEVER auto-links: linking two different people merges
 * clinical records, which is a patient-safety incident. Only authoritative
 * signals (a previously confirmed link, or a unique, conflict-free exact MRN)
 * auto-link; everything else goes to the human review queue.
 *
 * Facility scoping is enforced here, not assumed: MRNs and PCC patient ids
 * are only unique within (orgUuid, facId), so candidates from any other
 * facility are ignored outright.
 */
export function matchIdentity(pcc: PccPatientRef, candidates: RaPatientCandidate[]): MatchDecision {
  const local = candidates.filter(c => c.orgUuid === pcc.orgUuid && c.facId === pcc.facId);

  // Existing links: collect ALL of them. If corruption left two charts linked
  // to the same PCC record, auto-linking either one scatters data across both
  // depending on array order — one link auto-links, more than one disputes.
  const linkedToThis = local.filter(c => c.linkedPccPatientId === pcc.patientId);
  const onlyLink = linkedToThis[0];
  if (linkedToThis.length === 1 && onlyLink) {
    return { kind: 'auto-link', raPatientId: onlyLink.raPatientId, signal: 'existing-link' };
  }
  if (linkedToThis.length > 1) {
    return mrnReview(linkedToThis, () => 'more than one chart is linked to this PCC record — data needs cleanup');
  }

  const pccMrn = validMrn(pcc.medicalRecordNumber);
  if (pccMrn) {
    const mrnMatches = local.filter(c => validMrn(c.medicalRecordNumber) === pccMrn);
    if (mrnMatches.length > 0) {
      // Auto-link needs exactly one match that is unlinked, not previously
      // rejected by a human, and free of demographic conflicts. Every other
      // MRN situation goes to review with a per-chart reason — never a guess.
      const only = mrnMatches.length === 1 ? mrnMatches[0] : undefined;
      const dobConflict = Boolean(only?.birthDate && pcc.birthDate && only.birthDate !== pcc.birthDate);
      if (only && !isLinked(only) && !isRejected(pcc, only) && !dobConflict) {
        return { kind: 'auto-link', raPatientId: only.raPatientId, signal: 'exact-mrn' };
      }
      return mrnReview(mrnMatches, c => {
        if (isLinked(c)) return 'MRN matches a chart already linked to a different PCC record';
        if (isRejected(pcc, c)) return 'MRN matches a chart previously marked as a different person';
        if (mrnMatches.length > 1) return 'MRN matches more than one existing chart';
        return 'MRN matches, but date of birth differs';
      });
    }
  }

  const scored = local
    .filter(c => !isRejected(pcc, c)) // "not the same person" is remembered
    .map(c => {
      const s = scoreCandidate(pcc, c);
      if (isLinked(c)) s.reasons.push('chart is already linked to a different PCC record');
      return s;
    })
    .filter(s => s.score >= REVIEW_THRESHOLD)
    .sort((a, b) => b.score - a.score);

  return scored.length > 0 ? review(scored) : { kind: 'create' };
}

function scoreCandidate(pcc: PccPatientRef, c: RaPatientCandidate): ScoredCandidate {
  let score = 0;
  const reasons: string[] = [];
  const pccFirst = normalize(pcc.firstName);
  const pccLast = normalize(pcc.lastName);
  const cFirst = normalize(c.firstName);
  const cLast = normalize(c.lastName);

  if (pccLast && cLast === pccLast) {
    score += 0.4; reasons.push('last name matches');
  } else if (pccLast && cLast) {
    reasons.push('last name differs');
  }
  if (pccFirst && cFirst && cFirst === pccFirst) {
    score += 0.2; reasons.push('first name matches');
  } else if (pccFirst && cFirst && cFirst[0] === pccFirst[0]) {
    score += 0.1; reasons.push('first initial matches');
  }
  if (pcc.birthDate && c.birthDate === pcc.birthDate) {
    score += 0.4; reasons.push('date of birth matches');
  } else if (pcc.birthDate && c.birthDate) {
    reasons.push('date of birth differs');
  }
  if (!validMrn(c.medicalRecordNumber)) {
    reasons.push('chart has no MRN on file');
  }

  return { raPatientId: c.raPatientId, score: Math.min(1, Number(score.toFixed(2))), reasons };
}
