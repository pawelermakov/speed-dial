import { defaults, type Settings } from '../entities/models';
import type { SettingsOutbox } from '../entities/sync';
import { validateSettings } from './validation';

// Settings is the sole allowlist: identities, image data and bookmark IDs never
// pass through this adapter. Adding a setting also requires its validator.
export const settingKeys = Object.keys(defaults) as (keyof Settings)[];
export const syncPrefix = 'settings.v1.';
export const folderKey = 'selectedFolder.v1';
export function validSetting<K extends keyof Settings>(
  key: K,
  value: unknown,
): value is Settings[K] {
  if (!settingKeys.includes(key) || typeof value !== typeof defaults[key]) return false;
  try {
    const normalized = validateSettings({ ...defaults, movieSearch: true, [key]: value })[key];
    return normalized === value;
  } catch {
    return false;
  }
}
export function syncPatch(values: Record<string, unknown>): Partial<Settings> {
  const patch: Partial<Settings> = {};
  for (const key of settingKeys) {
    const value = values[syncPrefix + key];
    if (validSetting(key, value)) Object.assign(patch, { [key]: value });
  }
  return patch;
}

export function readOutbox(value: unknown): SettingsOutbox | null {
  if (!value || typeof value !== 'object') return null;
  const { scope, patch, fillOnly } = value as Partial<SettingsOutbox>;
  if ((typeof scope !== 'string' && scope !== null) || !patch || typeof patch !== 'object')
    return null;
  const fields = Object.fromEntries(
    settingKeys.filter((key) => validSetting(key, patch[key])).map((key) => [key, patch[key]]),
  );
  if (!Object.keys(fields).length) return null;
  const missing =
    Array.isArray(fillOnly) && scope !== null
      ? settingKeys.filter((key) => key in fields && fillOnly.includes(key))
      : [];
  return { scope, patch: fields, ...(missing.length ? { fillOnly: missing } : {}) };
}

export function readUnassignedOutbox(value: unknown, previous: SettingsOutbox | null) {
  if (previous?.scope === null) return previous;
  const unassigned = readOutbox(value);
  return unassigned?.scope === null ? unassigned : null;
}

// Trusted local snapshots may retain retired fields; imports stay strictly validated.
export function storedSettings(input: unknown): Settings {
  const source =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  return validateSettings(
    Object.fromEntries(
      settingKeys.filter((key) => validSetting(key, source[key])).map((key) => [key, source[key]]),
    ),
  );
}
