import type { FieldDef, FieldOverride, IsoDateTime, MergeOutcome } from './types';

/**
 * Field-level merge policy. RA-owned fields are never touched by sync.
 * PCC-owned fields normally take PCC's value, unless a therapist pinned a
 * local override (stale PCC data) — the override holds until it expires,
 * then PCC wins again.
 *
 * "Not provided" is anything a real JSON API emits for a missing field:
 * undefined, null, or an empty string. Clearing a value must be an explicit,
 * human-visible action (DESIGN.md §4.6) — never a quiet payload difference.
 *
 * Timestamps compare by epoch (Date.parse), so mixed precision is safe; the
 * expiry boundary is exclusive — at exactly expiresAt, PCC wins. A timestamp
 * that fails to parse fails SAFE: the override keeps holding, because a
 * corrupted date must not silently drop a therapist's pin.
 */
export function mergeField(
  def: FieldDef,
  pccValue: unknown,
  raValue: unknown,
  override: FieldOverride | undefined,
  now: IsoDateTime,
): MergeOutcome {
  if (def.owner === 'ra') return { value: raValue, source: 'ra', action: 'kept' };

  const provided = pccValue != null && pccValue !== '';

  if (override) {
    const nowMs = Date.parse(now);
    const expiresMs = Date.parse(override.expiresAt);
    if (Number.isNaN(nowMs) || Number.isNaN(expiresMs) || nowMs < expiresMs) {
      return { value: override.value, source: 'override', action: 'override-held' };
    }
    // Expired, but PCC no longer provides the field: the pinned value stays,
    // flagged as unresolved so the badge and expiry notification survive
    // instead of the correction quietly becoming an ordinary chart value.
    if (!provided) return { value: raValue, source: 'ra', action: 'override-expired-unresolved' };
    return { value: pccValue, source: 'pcc', action: 'override-expired' };
  }

  if (!provided) return { value: raValue, source: 'ra', action: 'kept' };
  return { value: pccValue, source: 'pcc', action: 'applied' };
}
