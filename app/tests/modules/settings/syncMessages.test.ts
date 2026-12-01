import { describe, expect, it } from 'vitest';
import { parseSettingsSyncMessage } from '../../../modules/settings/adapters/api/syncMessages';
describe('sync wire validation', () => {
  it.each([
    null,
    [],
    { type: 'other', action: 'retry' },
    { type: 'settings-sync', action: 'other' },
    { type: 'settings-sync', action: 'patch', value: [] },
    { type: 'settings-sync', action: 'folder', value: 'x'.repeat(257) },
    { type: 'settings-sync', action: 'confirm', value: 'true' },
    { type: 'settings-sync', action: 'confirm', value: true },
    { type: 'settings-sync', action: 'confirm', value: { transfer: true } },
    {
      type: 'settings-sync',
      action: 'confirm',
      value: { transfer: true, scope: 'firefox-profile', localChanges: 'false' },
    },
    {
      type: 'settings-sync',
      action: 'confirm',
      value: { transfer: true, scope: 'someone@example.invalid' },
    },
  ])('rejects malformed input %j', (value) => {
    expect(parseSettingsSyncMessage(value)).toBeNull();
  });
  it('decodes valid messages while leaving untrusted patch fields to coordinator validation', () => {
    for (const action of ['initialize', 'retry', 'flush'])
      expect(parseSettingsSyncMessage({ type: 'settings-sync', action })).toEqual({
        type: 'settings-sync',
        action,
      });
    expect(
      parseSettingsSyncMessage({
        type: 'settings-sync',
        action: 'patch',
        value: { width: 'bad', space: 12 },
      }),
    ).toEqual({ type: 'settings-sync', action: 'patch', value: { width: 'bad', space: 12 } });
    for (const scope of ['a'.repeat(64), 'signed-out', 'firefox-profile']) {
      const decision = {
        type: 'settings-sync',
        action: 'confirm',
        value: { scope, transfer: false },
      };
      expect(parseSettingsSyncMessage(decision)).toEqual(decision);
      const withChanges = { ...decision, value: { ...decision.value, localChanges: true } };
      expect(parseSettingsSyncMessage(withChanges)).toEqual(withChanges);
    }
    expect(
      parseSettingsSyncMessage({ type: 'settings-sync', action: 'folder', value: 'root' }),
    ).toEqual({ type: 'settings-sync', action: 'folder', value: 'root' });
  });
});
