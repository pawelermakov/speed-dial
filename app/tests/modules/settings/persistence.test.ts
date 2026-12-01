import { describe, expect, it, vi } from 'vitest';
import { defaults } from '../../../modules/settings/entities/models';
import { createSettingsModule } from '../../helpers/settings';
import { validateSettings } from '../../../modules/settings/helpers/validation';
import { LocalizedError, errorMessage } from '../../../common/i18n/errors';
import { formatMessage } from '../../helpers/i18n';
import { message } from '../../../common/i18n/messages';
import type { BackgroundAsset } from '../../../modules/appearance';
describe('settings persistence ports', () => {
  it.each([false, true])(
    'restores settings/background after source failure, rollback failure=%s',
    async (failRollback) => {
      let stored = { value: { ...defaults } };
      const original: BackgroundAsset = { key: 'background', blob: new Blob(['old']) };
      let background = original;
      const service = createSettingsModule({
        storage: {
          getValue: async () => stored,
          prepareWrite: async (value) => ({
            commit: async () => {
              const previous = stored;
              stored = value;
              return async () => {
                stored = previous;
              };
            },
          }),
        },
        background: {
          readStored: async () => background,
          save: async (blob) => {
            background = { key: 'background', blob: blob! };
          },
          restore: async (value) => {
            if (failRollback) throw new Error('restore failed');
            background = value!;
          },
        },
        source: {
          folder: async () => ({}),
          selectRoot: async () => {
            throw new Error('source failed');
          },
        },
        validate: validateSettings,
        error: (value) => new LocalizedError(value),
        errorText: errorMessage,
      });
      const failure = service.saveSettings({
        settings: { ...defaults, width: 80 },
        background: new Blob(['new']),
        rootId: 'other',
      });
      await expect(failure).rejects.toThrowLocalized('source failed');
      expect(stored.value).toEqual(defaults);
      if (failRollback)
        await expect(failure).rejects.toThrowLocalized(
          formatMessage(message('settings.errors.partial_restore')),
        );
      else expect(background).toBe(original);
    },
  );
  it('merges a patch with the current stored values', async () => {
    let stored = { value: { ...defaults, space: 12 } };
    const prepareWrite = vi.fn(async (value: typeof stored) => ({
      commit: async () => {
        const previous = stored;
        stored = value;
        return async () => {
          stored = previous;
        };
      },
    }));
    const service = createSettingsModule({
      storage: { getValue: async () => stored, prepareWrite },
      background: {
        readStored: async () => undefined,
        save: async () => {},
        restore: async () => {},
      },
      source: { folder: async () => ({}), selectRoot: async () => {} },
      validate: validateSettings,
      error: (value) => new LocalizedError(value),
      errorText: errorMessage,
    });
    expect(await service.patchSettings({ width: 85 })).toMatchObject({ width: 85, space: 12 });
    expect(stored.value.space).toBe(12);
  });
  it('rejects a patch from a different account and keeps an unknown account unassigned', async () => {
    const stored = { value: { ...defaults, width: 72 } };
    const commit = vi.fn(async () => async () => {});
    const prepareWrite = vi.fn(async () => ({ commit }));
    const service = createSettingsModule({
      storage: { getValue: async () => stored, prepareWrite },
      background: {
        readStored: async () => undefined,
        save: async () => {},
        restore: async () => {},
      },
      source: { folder: async () => ({}), selectRoot: async () => {} },
      validate: validateSettings,
      error: (value) => new LocalizedError(value),
      errorText: errorMessage,
    });

    await expect(service.patchSettings({ width: 81 }, 'previous-profile')).rejects.toThrowLocalized(
      formatMessage(message('sync.errors.account_changed_before_save')),
    );
    expect(prepareWrite).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();

    await expect(service.patchSettings({ width: 84 }, null)).resolves.toMatchObject({ width: 84 });
    expect(prepareWrite).toHaveBeenCalledExactlyOnceWith(
      { value: { ...defaults, width: 84 } },
      false,
      null,
    );
    expect(commit).toHaveBeenCalledTimes(1);
  });
});
