import type { BrowserStorage } from '../../../../common/infrastructure/browser/storage';
import { readOutbox, settingKeys, storedSettings } from '../../schema';
import { lastKnownScopeKey, outboxKey } from '../../entities/sync';
import type { SettingsEnvelope } from '../../entities/models';
import type { SettingsPort, SettingsChangeSink } from '../../services/interfaces';
import type { SettingsBrowserApi } from '../api';
export class SettingsStorage implements SettingsPort {
  private readonly localItem;
  constructor(
    storage: BrowserStorage,
    private readonly local: SettingsBrowserApi['storage']['local'],
    private readonly scope: () => Promise<string | null>,
    private readonly changed: SettingsChangeSink,
  ) {
    this.localItem = storage.defineItem<SettingsEnvelope>('local:settings');
  }

  getValue = async () => {
    const value = await this.localItem.getValue();
    return value ? { value: storedSettings(value.value) } : null;
  };
  watch: NonNullable<SettingsPort['watch']> = (callback) =>
    this.localItem.watch((value) =>
      callback(value ? { value: storedSettings(value.value) } : null),
    );
  setValue = async (envelope: SettingsEnvelope, replace = false) => {
    const detected = await this.scope();
    const current = await this.local.get(['settings', outboxKey, lastKnownScopeKey]);
    const previous = readOutbox(current[outboxKey]);
    const lastKnown = current[lastKnownScopeKey];
    const scope = detected ?? previous?.scope ?? (typeof lastKnown === 'string' ? lastKnown : null);
    const sameQueue =
      previous && (previous.scope === scope || (previous.scope === null && detected === null));
    const before = storedSettings((current.settings as SettingsEnvelope | undefined)?.value);
    const patch = Object.fromEntries(
      settingKeys
        .filter((key) => replace || before[key] !== envelope.value[key])
        .map((key) => [key, envelope.value[key]]),
    );
    if (!Object.keys(patch).length) {
      await this.local.set({ settings: envelope });
      return;
    }
    await this.local.set({
      settings: envelope,
      [outboxKey]: {
        scope,
        patch: { ...(sameQueue ? previous.patch : {}), ...patch },
      },
      ...(detected !== null && detected !== lastKnown ? { [lastKnownScopeKey]: detected } : {}),
    });
    // The message wakes the background; the local write already owns the data.
    this.changed(patch);
  };
}
