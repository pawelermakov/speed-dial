import { defaults, type Settings } from '../entities/models';
import type { BackgroundAsset } from '../../appearance';
import type { SearchProviderId } from '../../search';
import type { ISettingsService, SettingsServicePorts, SaveSettingsInput } from './interfaces';
import { message, joinMessages } from '../../../common/i18n/messages';
export class SettingsService implements ISettingsService {
  constructor(private readonly ports: SettingsServicePorts) {}

  getValue = () => this.ports.storage.getValue();
  watch: ISettingsService['watch'] = (callback) =>
    this.ports.storage.watch?.(callback) ?? (() => {});
  get sync() {
    return this.ports.sync;
  }

  saveSettings = async ({
    settings,
    background,
    rootId,
    replace = false,
    syncScope,
  }: SaveSettingsInput) => {
    const next = this.ports.validate(settings);
    if (rootId !== undefined) await this.ports.source.folder(rootId);
    const previous = await this.ports.storage.getValue();
    let previousSettings: Settings;
    try {
      previousSettings = this.ports.validate(previous?.value);
    } catch {
      previousSettings = { ...defaults };
    }
    const settingsChanged = (Object.keys(defaults) as Array<keyof Settings>).some(
      (key) => next[key] !== previousSettings[key],
    );
    let previousBackground: BackgroundAsset | undefined;
    let restoreSettings: (() => Promise<void>) | undefined;
    let wroteBackground = false;
    try {
      const prepared =
        settingsChanged || replace
          ? await this.ports.storage.prepareWrite({ value: next }, replace, syncScope)
          : undefined;
      if (background !== undefined) {
        previousBackground = await this.ports.background.readStored();
        await this.ports.background.save(background);
        wroteBackground = true;
      }
      restoreSettings = await prepared?.commit();
      // Commit the source last: failed writes cannot silently switch the root.
      if (rootId !== undefined) await this.ports.source.selectRoot(rootId);
    } catch (error) {
      const rollback = await Promise.allSettled([
        restoreSettings?.(),
        wroteBackground ? this.ports.background.restore(previousBackground) : Promise.resolve(),
      ]);
      const detail = rollback.some((result) => result.status === 'rejected')
        ? message('settings.errors.partial_restore')
        : '';
      throw this.ports.error(joinMessages([this.ports.errorText(error), detail], ''));
    }
  };
  saveSearchProvider = async (searchProvider: SearchProviderId) => {
    await this.patchSettings({ searchProvider });
  };
  patchSettings: ISettingsService['patchSettings'] = async (patch, syncScope) => {
    if (Object.keys(patch).some((key) => !Object.hasOwn(defaults, key)))
      throw this.ports.error(message('validation.settings.unknown_field'));
    const current = this.ports.validate((await this.ports.storage.getValue())?.value);
    const next = this.ports.validate({ ...current, ...patch });
    if (typeof syncScope === 'string' && (await this.sync.getStatus()).scope !== syncScope)
      throw this.ports.error(message('sync.errors.account_changed_before_save'));
    await this.saveSettings({ settings: next, syncScope });
    return next;
  };
}
