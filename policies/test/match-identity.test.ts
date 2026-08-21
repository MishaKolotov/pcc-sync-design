import { describe, expect, it } from 'vitest';
import { matchIdentity } from '../src/match-identity';
import type { PccPatientRef, RaPatientCandidate } from '../src/types';

const betty: PccPatientRef = {
  orgUuid: 'org-1', facId: 12, patientId: 4711,
  medicalRecordNumber: 'MRN-0042',
  firstName: 'Betty', lastName: 'Harmon', birthDate: '1948-03-14',
};

const chart = (over: Partial<RaPatientCandidate>): RaPatientCandidate => ({
  raPatientId: 'ra-1', orgUuid: 'org-1', facId: 12,
  firstName: 'Betty', lastName: 'Harmon', birthDate: '1948-03-14', ...over,
});

describe('matchIdentity', () => {
  it('re-links a previously confirmed chart even if the name changed since', () => {
    const d = matchIdentity(betty, [chart({ raPatientId: 'ra-9', linkedPccPatientId: 4711, lastName: 'Miller' })]);
    expect(d).toEqual({ kind: 'auto-link', raPatientId: 'ra-9', signal: 'existing-link' });
  });

  it('auto-links on a unique exact MRN match', () => {
    const d = matchIdentity(betty, [chart({ medicalRecordNumber: 'MRN-0042', firstName: 'Elizabeth' })]);
    expect(d).toEqual({ kind: 'auto-link', raPatientId: 'ra-1', signal: 'exact-mrn' });
  });

  it('sends an MRN that matches two charts to review instead of guessing', () => {
    const d = matchIdentity(betty, [
      chart({ raPatientId: 'ra-1', medicalRecordNumber: 'MRN-0042' }),
      chart({ raPatientId: 'ra-2', medicalRecordNumber: 'MRN-0042' }),
    ]);
    expect(d.kind).toBe('review');
  });

  it('NEVER auto-links on demographics alone, even on a perfect match (patient safety)', () => {
    const d = matchIdentity({ ...betty, medicalRecordNumber: undefined }, [chart({})]);
    expect(d.kind).toBe('review');
  });

  it('scores last name + DOB into the review queue with readable reasons', () => {
    const d = matchIdentity({ ...betty, medicalRecordNumber: undefined }, [chart({ firstName: 'Roberta' })]);
    if (d.kind !== 'review') throw new Error('expected review');
    expect(d.candidates[0]?.score).toBeGreaterThanOrEqual(0.55);
    expect(d.candidates[0]?.reasons).toContain('date of birth matches');
  });

  it('creates a new chart when nothing is close', () => {
    const d = matchIdentity(betty, [chart({ firstName: 'Carl', lastName: 'Nguyen', birthDate: '1939-01-02', medicalRecordNumber: 'MRN-7' })]);
    expect(d).toEqual({ kind: 'create' });
  });

  it('sends a new PCC id whose MRN matches an already-linked chart to review (PCC-side merge / readmission)', () => {
    const d = matchIdentity({ ...betty, patientId: 9999 }, [chart({ linkedPccPatientId: 4711, medicalRecordNumber: 'MRN-0042' })]);
    if (d.kind !== 'review') throw new Error('expected review');
    expect(d.candidates[0]?.reasons).toContain('MRN matches a chart already linked to a different PCC record');
  });

  it('sends a demographic twin of an already-linked chart to review instead of creating a duplicate', () => {
    const d = matchIdentity({ ...betty, patientId: 9999, medicalRecordNumber: undefined }, [chart({ linkedPccPatientId: 4711 })]);
    expect(d.kind).toBe('review');
  });

  it('never auto-links on a shared all-digit placeholder MRN (000000 on both sides)', () => {
    const d = matchIdentity(
      { ...betty, medicalRecordNumber: '000000' },
      [chart({ raPatientId: 'ra-x', firstName: 'Carl', lastName: 'Nguyen', birthDate: '1939-01-02', medicalRecordNumber: '000000' })],
    );
    expect(d).toEqual({ kind: 'create' });
  });

  it('demotes an exact MRN match to review when the dates of birth conflict', () => {
    const d = matchIdentity(betty, [chart({ medicalRecordNumber: 'MRN-0042', firstName: 'Carl', lastName: 'Nguyen', birthDate: '1939-01-02' })]);
    if (d.kind !== 'review') throw new Error('expected review');
    expect(d.candidates[0]?.reasons).toContain('MRN matches, but date of birth differs');
  });

  it('disputes to review when two charts are linked to the same PCC record, in any order', () => {
    const a = chart({ raPatientId: 'ra-1', linkedPccPatientId: 4711 });
    const b = chart({ raPatientId: 'ra-2', linkedPccPatientId: 4711 });
    for (const order of [[a, b], [b, a]]) {
      const d = matchIdentity(betty, order);
      expect(d.kind).toBe('review');
    }
  });

  it('ignores candidates from another facility even on an exact MRN match', () => {
    const d = matchIdentity(betty, [chart({ facId: 7, medicalRecordNumber: 'MRN-0042' })]);
    expect(d).toEqual({ kind: 'create' });
  });

  it('remembers "not the same person": rejected pairs never re-enter the review queue', () => {
    const d = matchIdentity({ ...betty, medicalRecordNumber: undefined }, [chart({ rejectedPccPatientIds: [4711] })]);
    expect(d).toEqual({ kind: 'create' });
  });

  it('routes an exact MRN match on a previously rejected pair to review, never auto-link', () => {
    const d = matchIdentity(betty, [chart({ medicalRecordNumber: 'MRN-0042', rejectedPccPatientIds: [4711] })]);
    if (d.kind !== 'review') throw new Error('expected review');
    expect(d.candidates[0]?.reasons).toContain('MRN matches a chart previously marked as a different person');
  });

  it('treats a runtime null linkedPccPatientId as unlinked (MRN still auto-links)', () => {
    const c = chart({ medicalRecordNumber: 'MRN-0042', firstName: 'Elizabeth' });
    (c as { linkedPccPatientId: unknown }).linkedPccPatientId = null;
    expect(matchIdentity(betty, [c])).toEqual({ kind: 'auto-link', raPatientId: 'ra-1', signal: 'exact-mrn' });
  });

  it('surfaces negative signals in review reasons (matching names, conflicting DOB)', () => {
    const d = matchIdentity(
      { ...betty, medicalRecordNumber: undefined, firstName: 'Harold', lastName: 'Nakamura', birthDate: '1939-01-12' },
      [chart({ firstName: 'Harold', lastName: 'Nakamura', birthDate: '1939-01-21' })],
    );
    if (d.kind !== 'review') throw new Error('expected review');
    expect(d.candidates[0]?.reasons).toContain('date of birth differs');
  });

  it('never auto-links on a shared placeholder MRN (N/A on both sides)', () => {
    const d = matchIdentity(
      { ...betty, medicalRecordNumber: 'N/A' },
      [chart({ raPatientId: 'ra-x', firstName: 'Carl', lastName: 'Nguyen', birthDate: '1939-01-02', medicalRecordNumber: 'N/A' })],
    );
    expect(d).toEqual({ kind: 'create' });
  });

  it('matches MRNs case- and whitespace-insensitively', () => {
    const d = matchIdentity({ ...betty, medicalRecordNumber: ' mrn-0042 ' }, [chart({ medicalRecordNumber: 'MRN-0042', firstName: 'Elizabeth' })]);
    expect(d).toEqual({ kind: 'auto-link', raPatientId: 'ra-1', signal: 'exact-mrn' });
  });

  it('scores identical non-Latin names into review instead of silently duplicating', () => {
    const d = matchIdentity(
      { orgUuid: 'org-1', facId: 12, patientId: 5000, firstName: 'Михаил', lastName: 'Иванов', birthDate: '1950-02-02' },
      [chart({ raPatientId: 'ra-cyr', firstName: 'Михаил', lastName: 'Иванов', birthDate: '1950-02-02' })],
    );
    expect(d.kind).toBe('review');
  });

  it('treats a weak partial (last name only) as below the review threshold', () => {
    const d = matchIdentity({ ...betty, medicalRecordNumber: undefined }, [chart({ firstName: 'Karen', birthDate: '1950-06-01' })]);
    expect(d).toEqual({ kind: 'create' });
  });
});
