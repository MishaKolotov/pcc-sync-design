import type { MatchDecision, PccPatientRef, RaPatientCandidate, ScoredCandidate } from './types';

export const REVIEW_THRESHOLD = 0.55;

const normalize = (s: string | undefined): string => {
  const base = (s ?? '').toLowerCase().normalize('NFKD');
  const latin = base.replace(/[^a-z]/g, '');
  // Non-Latin names would strip to '' and never score — fall back to the
  // case-folded original so identical names still reach the review queue.
  return latin || base.trim();
};

const PLACEHOLDER_MRNS = new Set(['', 'N/A', 'NA', 'NONE', 'UNKNOWN', 'PENDING', '0', '-', '--']);

/**
 * MRNs arrive dirty. Trim + uppercase, then reject placeholder values and
 * implausible strings: a shared placeholder ('N/A' on both sides) must never
 * auto-link two different people. Invalid MRN → undefined, and the patient
 * falls through to demographic scoring as if no MRN was provided.
 */
const validMrn = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined;
  const mrn = raw.trim().toUpperCase();
  if (PLACEHOLDER_MRNS.has(mrn)) return undefined;
  if (mrn.length < 3 || !/\d/.test(mrn)) return undefined;
  return mrn;
};

/**
 * Decide how an incoming PCC patient maps onto existing RehabAlpha charts.
 * Fuzzy similarity NEVER auto-links: linking two different people merges
 * clinical records, which is a patient-safety incident. Only authoritative
 * signals (a previously confirmed link, or a unique exact MRN) auto-link;
 * everything else goes to the human review queue.
 *
 * Candidates MUST all come from the same facility (orgUuid + facId): MRNs are
 * facility-scoped, and cross-facility candidate lists would let a colliding
 * MRN from another building auto-link strangers.
 */
export function matchIdentity(pcc: PccPatientRef, candidates: RaPatientCandidate[]): MatchDecision {
  const existing = candidates.find(c => c.linkedPccPatientId === pcc.patientId);
  if (existing) return { kind: 'auto-link', raPatientId: existing.raPatientId, signal: 'existing-link' };

  const pccMrn = validMrn(pcc.medicalRecordNumber);
  if (pccMrn) {
    const mrnMatches = candidates.filter(c => validMrn(c.medicalRecordNumber) === pccMrn);
    // An MRN pointing at a chart that is already linked to a DIFFERENT PCC record
    // is a PCC-side merge or a readmission under a new id — never auto-link,
    // never create a twin chart; a human untangles it.
    if (mrnMatches.some(c => c.linkedPccPatientId !== undefined)) {
      return {
        kind: 'review',
        candidates: mrnMatches.map(c => ({
          raPatientId: c.raPatientId,
          score: 1,
          reasons: [
            c.linkedPccPatientId !== undefined
              ? 'MRN matches a chart already linked to a different PCC record'
              : 'MRN matches',
          ],
        })),
      };
    }
    const first = mrnMatches[0];
    if (mrnMatches.length === 1 && first) {
      return { kind: 'auto-link', raPatientId: first.raPatientId, signal: 'exact-mrn' };
    }
    if (mrnMatches.length > 1) {
      return {
        kind: 'review',
        candidates: mrnMatches.map(c => ({
          raPatientId: c.raPatientId,
          score: 1,
          reasons: ['MRN matches more than one existing chart'],
        })),
      };
    }
  }

  const scored = candidates
    .map(c => {
      const s = scoreCandidate(pcc, c);
      if (c.linkedPccPatientId !== undefined) {
        s.reasons.push('chart is already linked to a different PCC record');
      }
      return s;
    })
    .filter(s => s.score >= REVIEW_THRESHOLD)
    .sort((a, b) => b.score - a.score);

  return scored.length > 0 ? { kind: 'review', candidates: scored } : { kind: 'create' };
}

function scoreCandidate(pcc: PccPatientRef, c: RaPatientCandidate): ScoredCandidate {
  let score = 0;
  const reasons: string[] = [];
  const pccFirst = normalize(pcc.firstName);
  const cFirst = normalize(c.firstName);

  if (normalize(c.lastName) === normalize(pcc.lastName) && normalize(pcc.lastName) !== '') {
    score += 0.4; reasons.push('last name matches');
  }
  if (pccFirst && cFirst && cFirst === pccFirst) {
    score += 0.2; reasons.push('first name matches');
  } else if (pccFirst && cFirst && cFirst[0] === pccFirst[0]) {
    score += 0.1; reasons.push('first initial matches');
  }
  if (pcc.birthDate && c.birthDate === pcc.birthDate) {
    score += 0.4; reasons.push('date of birth matches');
  }

  return { raPatientId: c.raPatientId, score: Math.min(1, Number(score.toFixed(2))), reasons };
}
