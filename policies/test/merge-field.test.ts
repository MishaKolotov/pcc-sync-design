import { describe, expect, it } from 'vitest';
import { mergeField } from '../src/merge-field';
import type { FieldOverride } from '../src/types';

const NOW = '2026-08-24T12:00:00Z';
const pccOwned = { path: 'demographics.attendingPhysician', owner: 'pcc' as const };
const raOwned = { path: 'therapy.preferredName', owner: 'ra' as const };

const override: FieldOverride = {
  value: 'Dr. Chen', reason: 'PCC still lists the retired physician',
  pinnedBy: 'user-7', pinnedAt: '2026-08-20T09:00:00Z', expiresAt: '2026-08-27T09:00:00Z',
};

describe('mergeField', () => {
  it('never touches RA-owned fields (therapist-editable attributes missing from PCC)', () => {
    expect(mergeField(raOwned, 'ignored', 'Bee', undefined, NOW))
      .toEqual({ value: 'Bee', source: 'ra', action: 'kept' });
  });

  it('applies the PCC value to a PCC-owned field with no override', () => {
    expect(mergeField(pccOwned, 'Dr. Smith', 'Dr. Old', undefined, NOW))
      .toEqual({ value: 'Dr. Smith', source: 'pcc', action: 'applied' });
  });

  it('holds an active override against incoming stale PCC data', () => {
    expect(mergeField(pccOwned, 'Dr. Retired', 'Dr. Chen', override, NOW))
      .toEqual({ value: 'Dr. Chen', source: 'override', action: 'override-held' });
  });

  it('lets PCC win again once the override expires', () => {
    expect(mergeField(pccOwned, 'Dr. Smith', 'Dr. Chen', override, '2026-08-28T00:00:00Z'))
      .toEqual({ value: 'Dr. Smith', source: 'pcc', action: 'override-expired' });
  });

  it('flags an expired override as unresolved when the PCC payload omits the field', () => {
    expect(mergeField(pccOwned, undefined, 'Dr. Chen', override, '2026-08-28T00:00:00Z'))
      .toEqual({ value: 'Dr. Chen', source: 'ra', action: 'override-expired-unresolved' });
  });

  it('treats an explicit empty string from PCC as not provided (quiet payloads never clear)', () => {
    expect(mergeField(pccOwned, '', 'Dr. Chen', undefined, NOW))
      .toEqual({ value: 'Dr. Chen', source: 'ra', action: 'kept' });
  });

  it('fails safe on a corrupted expiry timestamp: the pin keeps holding', () => {
    const corrupted = { ...override, expiresAt: 'not-a-date' };
    expect(mergeField(pccOwned, 'Dr. Retired', 'Dr. Chen', corrupted, NOW))
      .toEqual({ value: 'Dr. Chen', source: 'override', action: 'override-held' });
  });

  it('treats an explicit null from PCC as not provided, never as clearing the field', () => {
    expect(mergeField(pccOwned, null, 'Dr. Chen', undefined, NOW))
      .toEqual({ value: 'Dr. Chen', source: 'ra', action: 'kept' });
  });

  it('expires the override at exactly expiresAt and under mixed timestamp precision', () => {
    expect(mergeField(pccOwned, 'Dr. Smith', 'Dr. Chen', override, '2026-08-27T09:00:00Z').action).toBe('override-expired');
    expect(mergeField(pccOwned, 'Dr. Smith', 'Dr. Chen', override, '2026-08-27T09:00:00.500Z').action).toBe('override-expired');
  });

  it('keeps the existing value when the PCC payload omits the field (absent ≠ cleared)', () => {
    expect(mergeField(pccOwned, undefined, 'Dr. Chen', undefined, NOW))
      .toEqual({ value: 'Dr. Chen', source: 'ra', action: 'kept' });
  });
});
