import { useUiI18n } from '../../../common/i18n';
import { message } from '../../../common/i18n/messages';
import { LocalizedError } from '../../../common/i18n/errors';
import { type MessageText } from '../../../common/i18n/contracts';
import { ref, shallowRef, watch, onUnmounted, type Ref } from 'vue';
import type { SearchProviderId, SearchSuggestion } from '../entities/models';
import { useSearchService } from '../context';
import type { ISearchService } from '../services/interfaces';

export function useProviderSuggestions(
  query: Ref<string>,
  provider: Ref<SearchProviderId>,
  service: ISearchService = useSearchService(),
  language = useUiI18n().language,
) {
  const { suggestions: providerSuggestions } = service;
  const items = shallowRef<SearchSuggestion[]>([]),
    error = ref<MessageText>(''),
    loaded = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined,
    request: AbortController | undefined,
    generation = 0;
  const stop = watch(
    [query, provider, language],
    () => {
      clearTimeout(timer);
      request?.abort();
      const current = ++generation;
      items.value = [];
      error.value = '';
      loaded.value = false;
      const text = query.value.trim(),
        source = provider.value;
      if (!text || source === 'bookmarks') return;
      timer = setTimeout(async () => {
        const controller = new AbortController();
        request = controller;
        try {
          const next = await providerSuggestions(source, text, controller.signal);
          if (current === generation) items.value = next;
        } catch (cause) {
          if (current === generation && !controller.signal.aborted) {
            const reason = cause instanceof LocalizedError ? cause.localized : undefined;
            error.value =
              reason &&
              typeof reason !== 'string' &&
              'key' in reason &&
              reason.key === 'search.errors.query_too_long'
                ? reason
                : message('search.suggestions.unavailable');
          }
        } finally {
          if (current === generation) loaded.value = true;
        }
      }, 250);
    },
    { flush: 'sync' },
  );
  onUnmounted(() => {
    generation++;
    stop();
    clearTimeout(timer);
    request?.abort();
  });
  return { items, error, loaded };
}
