import type { BrowserStorage } from '../../../../common/infrastructure/browser/storage';
import { readOutbox, readUnassignedOutbox, settingKeys, storedSettings } from '../../schema';
import { outboxKey, unassignedOutboxKey } from '../../entities/sync';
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
  prepareWrite: SettingsPort['prepareWrite'] = async (envelope, replace = false, syncScope) => {
    const scope = syncScope === undefined ? await this.scope() : syncScope;
    return { commit: () => this.write(envelope, replace, scope) };
  };

  private async write(envelope: SettingsEnvelope, replace: boolean, scope: string | null) {
    const current = await this.local.get(['settings', outboxKey, unassignedOutboxKey]);
    const restore = async () =>
      this.local.set({
        settings: current.settings ?? null,
        [outboxKey]: current[outboxKey] ?? null,
        [unassignedOutboxKey]: current[unassignedOutboxKey] ?? null,
      });
    const previous = readOutbox(current[outboxKey]);
    const unassigned = readUnassignedOutbox(current[unassignedOutboxKey], previous);
    const before = storedSettings((current.settings as SettingsEnvelope | undefined)?.value);
    const patch = Object.fromEntries(
      settingKeys
        .filter((key) => replace || before[key] !== envelope.value[key])
        .map((key) => [key, envelope.value[key]]),
    );
    if (!Object.keys(patch).length) {
      await this.local.set({ settings: envelope });
      return restore;
    }
    const changes: Record<string, unknown> = { settings: envelope };
    if (scope === null) {
      const pending = { scope, patch: { ...unassigned?.patch, ...patch } };
      changes[unassignedOutboxKey] = pending;
      if (previous?.scope === null) changes[outboxKey] = null;
    } else {
      const fillOnly =
        previous?.scope === scope
          ? previous.fillOnly?.filter((key) => !Object.hasOwn(patch, key))
          : undefined;
      changes[outboxKey] = {
        scope,
        patch: { ...(previous?.scope === scope ? previous.patch : {}), ...patch },
        ...(fillOnly?.length ? { fillOnly } : {}),
      };
      if (unassigned) {
        // A new explicit edit supersedes any older request for that same field.
        for (const key of settingKeys) if (Object.hasOwn(patch, key)) delete unassigned.patch[key];
        changes[unassignedOutboxKey] = Object.keys(unassigned.patch).length ? unassigned : null;
      }
    }
    await this.local.set(changes);
    // The message wakes the background; the local write already owns the data.
    this.changed(patch);
    return restore;
  }
}
