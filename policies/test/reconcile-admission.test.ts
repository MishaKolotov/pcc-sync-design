import { describe, expect, it } from 'vitest';
import { reconcileAdmission } from '../src/reconcile-admission';
import type { PccAdmissionEvent, RaAdmission } from '../src/types';

const ev = (over: Partial<PccAdmissionEvent>): PccAdmissionEvent => ({
  pccPatientId: 4711, pccAdmissionId: 900, type: 'admit', effectiveAt: '2026-08-24T10:00:00Z', ...over,
});

const adm = (over: Partial<RaAdmission>): RaAdmission => ({
  raAdmissionId: 'adm-1', raPatientId: 'ra-1', pccAdmissionId: 900, status: 'active', ...over,
});

describe('reconcileAdmission', () => {
  it('disputes events for a PCC patient with no confirmed RA chart (no shadow patients)', () => {
    const r = reconcileAdmission(ev({}), undefined, []);
    expect(r).toMatchObject({ action: 'dispute', code: 'admission.unlinkedPatient' });
  });

  it('attaches a brand-new admission to the linked chart', () => {
    const r = reconcileAdmission(ev({}), 'ra-1', []);
    expect(r).toEqual({ action: 'attach', raPatientId: 'ra-1', warnings: [] });
  });

  it('updates a known admission', () => {
    const r = reconcileAdmission(ev({ type: 'transfer' }), 'ra-1', [adm({})]);
    expect(r).toMatchObject({ action: 'update', raAdmissionId: 'adm-1' });
  });

  it('NEVER silently re-attaches an admission that belongs to a different RA patient', () => {
    const r = reconcileAdmission(ev({}), 'ra-1', [adm({ raPatientId: 'ra-OTHER' })]);
    expect(r).toMatchObject({ action: 'dispute', code: 'admission.patientMismatch' });
  });

  it('disputes a discharge for an admission RehabAlpha has never seen', () => {
    const r = reconcileAdmission(ev({ type: 'discharge', pccAdmissionId: 777 }), 'ra-1', [adm({})]);
    expect(r).toMatchObject({ action: 'dispute', code: 'admission.unattributedAdtRecord' });
  });

  it('creates a new admission on readmit instead of resurrecting the discharged one', () => {
    const r = reconcileAdmission(ev({ type: 'readmit', pccAdmissionId: 901 }), 'ra-1', [adm({ status: 'discharged' })]);
    expect(r).toMatchObject({ action: 'attach', raPatientId: 'ra-1' });
  });

  it('surfaces drift when a new admit arrives while another admission is still active', () => {
    const r = reconcileAdmission(ev({ pccAdmissionId: 901 }), 'ra-1', [adm({})]);
    if (r.action !== 'attach') throw new Error('expected attach');
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  it('disputes an event that arrives without a PCC admission id instead of joining manual admissions', () => {
    const noId = ev({});
    (noId as { pccAdmissionId: unknown }).pccAdmissionId = undefined;
    const r = reconcileAdmission(noId, 'ra-1', [adm({ pccAdmissionId: undefined })]);
    expect(r).toMatchObject({ action: 'dispute', code: 'admission.unattributedAdtRecord' });
  });

  it('disputes an unknown ADT event type instead of fabricating an admission', () => {
    const r = reconcileAdmission(ev({ type: 'bedhold' as never, pccAdmissionId: 902 }), 'ra-1', []);
    expect(r).toMatchObject({ action: 'dispute', code: 'admission.unattributedAdtRecord' });
  });

  it('warns when a transfer lands on an already-discharged admission', () => {
    const r = reconcileAdmission(ev({ type: 'transfer' }), 'ra-1', [adm({ status: 'discharged' })]);
    if (r.action !== 'update') throw new Error('expected update');
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  it('disputes regardless of array order when one PCC admission id sits on two patients', () => {
    const own = adm({});
    const other = adm({ raAdmissionId: 'adm-2', raPatientId: 'ra-OTHER' });
    for (const order of [[own, other], [other, own]]) {
      expect(reconcileAdmission(ev({}), 'ra-1', order)).toMatchObject({ action: 'dispute', code: 'admission.patientMismatch' });
    }
  });

  it('warns when a readmit reuses the id of a discharged admission instead of silently reviving it', () => {
    const r = reconcileAdmission(ev({ type: 'readmit' }), 'ra-1', [adm({ status: 'discharged' })]);
    if (r.action !== 'update') throw new Error('expected update');
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  it('surfaces drift when the active admission was entered by hand on a suspected duplicate chart', () => {
    const r = reconcileAdmission(ev({ pccAdmissionId: 901 }), 'ra-1', [adm({ raPatientId: 'ra-manual', pccAdmissionId: undefined })]);
    if (r.action !== 'attach') throw new Error('expected attach');
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  it('warns about an admit event landing on an already-discharged admission (out-of-order delivery)', () => {
    const r = reconcileAdmission(ev({}), 'ra-1', [adm({ status: 'discharged' })]);
    if (r.action !== 'update') throw new Error('expected update');
    expect(r.warnings.length).toBeGreaterThan(0);
  });
});
