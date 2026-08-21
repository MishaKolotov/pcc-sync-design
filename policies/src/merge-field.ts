import type { FieldDef, FieldOverride, IsoDateTime, MergeOutcome } from './types';

/**
 * Field-level merge policy. RA-owned fields are never touched by sync.
 * PCC-owned fields normally take PCC's value, unless a therapist pinned a
 * local override (stale PCC data) — the override holds until it expires,
 * then PCC wins again. A PCC payload that omits a field OR carries an
 * explicit null means "not provided", never "cleared": we keep the existing
 * value (fail-safe) — JSON APIs emit explicit nulls routinely.
 * Timestamps compare by epoch (Date.parse), so mixed precision is safe;
 * the expiry boundary is exclusive — at exactly expiresAt, PCC wins.
 */
export function mergeField(
  def: FieldDef,
  pccValue: unknown,
  raValue: unknown,
  override: FieldOverride | undefined,
  now: IsoDateTime,
): MergeOutcome {
  if (def.owner === 'ra') return { value: raValue, source: 'ra', action: 'kept' };

  if (override) {
    if (Date.parse(now) < Date.parse(override.expiresAt)) {
      return { value: override.value, source: 'override', action: 'override-held' };
    }
    // Expiry means PCC wins again — but only when PCC actually provides a value.
    // An absent field stays "not provided" even here; it never clears the chart.
    if (pccValue == null) return { value: raValue, source: 'ra', action: 'kept' };
    return { value: pccValue, source: 'pcc', action: 'override-expired' };
  }

  if (pccValue == null) return { value: raValue, source: 'ra', action: 'kept' };
  return { value: pccValue, source: 'pcc', action: 'applied' };
}
