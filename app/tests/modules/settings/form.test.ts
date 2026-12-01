import { afterEach, expect, it, vi } from 'vitest';
import { nextTick, reactive } from 'vue';
import { testTranslations } from '../../helpers/i18n';
import { useSettingsServices } from '../../../modules/settings/context';
import {
  useSettingsForm,
  type SettingsFormProps,
} from '../../../modules/settings/composables/useSettingsForm';
import { defaults } from '../../../modules/settings/entities/models';

vi.mock('../../../modules/settings/context', () => ({ useSettingsServices: vi.fn() }));
vi.mock('../../../common/i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../common/i18n')>()),
  useUiI18n: () => testTranslations,
}));
vi.mock('vue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue')>()),
  onMounted: () => {},
  onUnmounted: () => {},
}));

afterEach(() => vi.useRealTimers());

function setupForm(captureSyncScope = vi.fn().mockResolvedValue('A')) {
  vi.useFakeTimers();
  vi.mocked(useSettingsServices).mockReturnValue({
    source: { choices: async () => [] },
    sync: {
      getStatus: vi.fn(),
      getValue: async () => null,
      watch: () => () => {},
      request: async () => {},
    },
    events: { subscribe: () => () => {} },
  });
  const updateSettings = vi.fn<SettingsFormProps['updateSettings']>().mockResolvedValue(true);
  const props = reactive<SettingsFormProps>({
    settings: { ...defaults, width: 72 },
    busy: false,
    rootId: null,
    operationError: '',
    hasBackground: false,
    captureSyncScope,
    updateSettings,
    changeRoot: async () => true,
    changeBackground: async () => true,
  });
  const emit = vi.fn();
  const form = useSettingsForm(props, emit);
  const input = (value: string, valid = true) =>
    form.input('width', { target: { value, validity: { valid } } } as unknown as Event);
  return { form, input, props, emit, updateSettings };
}

it('passes the account captured when the user entered a value through the autosave delay', async () => {
  const captured = Promise.withResolvers<string | null>();
  const captureSyncScope = vi.fn().mockReturnValueOnce(captured.promise).mockResolvedValue('B');
  const { form, input, updateSettings } = setupForm(captureSyncScope);
  input('84');
  expect(captureSyncScope).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(274);
  expect(updateSettings).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  expect(captureSyncScope).toHaveBeenCalledTimes(1);
  expect(updateSettings).toHaveBeenCalledTimes(1);
  const [patch, scope] = updateSettings.mock.calls[0]!;
  expect(patch).toEqual({ width: 84 });
  captured.resolve('A');
  await expect(scope).resolves.toBe('A');
  input('86');
  await form.flush();
  await expect(updateSettings.mock.calls[1]![1]).resolves.toBe('B');
});

it.each(['blur', 'timer'])(
  'cancels a superseded number on %s and clears errors on correction',
  async (trigger) => {
    const { form, input, props, emit, updateSettings } = setupForm();
    form.focused.value = 'width';
    input('75');
    input('750', false);
    if (trigger === 'timer') await vi.advanceTimersByTimeAsync(300);
    form.focused.value = undefined;
    await form.flushField('width', true);
    await form.action();
    expect(updateSettings).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(form.error.value).toMatchObject({ key: 'settings.errors.correct_before_managing_data' });

    props.settings = { ...props.settings, width: 89 };
    await nextTick();
    expect(form.values.width).toBe('750');
    expect(form.inputErrors.width).toMatchObject({ key: 'validation.number.range' });
    input('83');
    expect(form.inputErrors.width).toBeUndefined();
    expect(form.error.value).toBe('');
    await form.action();
    expect(emit).toHaveBeenCalledExactlyOnceWith('manage');
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ width: 83 }, expect.any(Promise));
  },
);
