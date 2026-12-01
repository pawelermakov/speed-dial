<script setup lang="ts">
import { useUiI18n } from '../../../common/i18n';

import { ref, computed, watch, onMounted, onUnmounted } from 'vue';
import InfoTooltip from '../../../common/components/InfoTooltip.vue';
import { ui } from '../../../common/ui/controls';
import type { SyncInfo, SyncState } from '../entities/sync';
import { useSettingsServices } from '../context';
const { sync } = useSettingsServices();
const { t: $t, formatMessage } = useUiI18n();

defineProps<{ tooltipTarget?: string }>();
const account = ref<SyncInfo>({ status: 'unknown', email: '', scope: null });
const status = computed(() => account.value.status);
const email = computed(() => account.value.email);
const checking = ref(false);
const confirming = ref(false);
const state = ref<SyncState | null>(null);
let receivedState = false;
const unwatch = sync.watch((value) => {
  receivedState = true;
  state.value = value;
});
let generation = 0;
const confirmationScope = computed(() => {
  const scope = account.value.scope;
  return state.value?.confirm && state.value.scope === scope ? scope : null;
});
const labels = {
  get enabled() {
    return $t('sync.status.enabled');
  },
  get disabled() {
    return $t('sync.status.disabled');
  },
  get unknown() {
    return $t('sync.status.unknown');
  },
  get unavailable() {
    return $t('sync.status.unavailable');
  },
};
const info = computed(
  () =>
    ({
      get enabled() {
        return $t('sync.help.chrome_enabled');
      },
      get disabled() {
        return $t('sync.help.chrome_disabled');
      },
      get unknown() {
        return $t('sync.help.chrome_unknown');
      },
      get unavailable() {
        return $t('sync.help.firefox');
      },
    })[status.value],
);
const icons = {
  enabled: 'circle-check',
  disabled: 'circle-x',
  unknown: 'circle-help',
  unavailable: 'circle-help',
};
async function refreshAccount() {
  const current = ++generation;
  const next = await sync.getStatus();
  if (current === generation) account.value = next;
}
watch(
  () => state.value?.scope,
  (scope) => {
    if (scope !== account.value.scope)
      account.value = { status: 'unknown', email: '', scope: null };
    void refreshAccount();
  },
);
async function check() {
  if (checking.value) return;
  checking.value = true;
  try {
    await sync.request('retry');
    await refreshAccount();
  } finally {
    checking.value = false;
  }
}
async function confirm(transfer: boolean) {
  const scope = confirmationScope.value;
  if (!scope || confirming.value || checking.value) return;
  confirming.value = true;
  try {
    await sync.request('confirm', { transfer, scope, localChanges: !!state.value?.localChanges });
  } finally {
    confirming.value = false;
  }
}
onMounted(() => {
  void check();
  void sync.getValue().then((value) => {
    if (!receivedState) state.value = value;
  });
});
onUnmounted(() => {
  generation++;
  unwatch();
});
</script>
<template>
  <section class="relative mb-5 text-base" :aria-label="$t('sync.title')">
    <div class="flex items-center gap-2 mb-2">
      <h3 class="text-base leading-7 font-bold">{{ $t('sync.title') }}</h3>
      <InfoTooltip :target="tooltipTarget" id="sync-info" :label="$t('sync.help.label')">{{
        info
      }}</InfoTooltip>
    </div>
    <div class="sync-account grid gap-0">
      <p
        role="status"
        class="flex items-center gap-1.5 font-medium"
        :class="
          status === 'enabled'
            ? 'text-[var(--success)]'
            : status === 'disabled'
              ? 'text-[var(--danger)]'
              : 'text-[var(--ui-text)]'
        "
      >
        <svg
          :data-icon="icons[status]"
          class="size-5 shrink-0"
          :class="
            status === 'enabled'
              ? 'text-[var(--success)]'
              : status === 'disabled'
                ? 'text-[var(--danger)]'
                : 'text-[var(--text-secondary)]'
          "
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="9" />
          <path v-if="status === 'enabled'" d="m8 12 3 3 5-6" />
          <path v-else-if="status === 'disabled'" d="m9 9 6 6m0-6-6 6" />
          <path v-else d="M9.5 9a2.5 2.5 0 1 1 4 2c-1 .6-1.5 1-1.5 2m0 3h.01" /></svg
        ><span>{{ labels[status] }}</span>
      </p>
      <p
        class="sync-email min-w-0 truncate pl-[26px] text-sm leading-5 font-normal text-[var(--text-secondary)]"
        :tabindex="email ? 0 : undefined"
        :title="email || undefined"
      >
        {{
          email ||
          (status === 'unavailable'
            ? $t('sync.firefox.check_settings')
            : $t('sync.account.unavailable'))
        }}
      </p>
    </div>
    <div v-if="state?.error" role="alert" class="sync-notice ui-caption mt-2">
      <p>{{ formatMessage(state.error) }}</p>
      <button
        type="button"
        class="sync-action mt-3"
        :class="ui.button"
        :aria-busy="checking"
        :disabled="checking"
        @click="check"
      >
        <span class="ui-action-label">{{ $t('common.retry') }}</span>
      </button>
    </div>
    <div v-if="confirmationScope" :key="confirmationScope" class="sync-notice ui-caption mt-3">
      <p>
        {{
          state?.localChanges
            ? $t('sync.confirmation.changes')
            : $t('sync.confirmation.description')
        }}
      </p>
      <div class="grid gap-2 mt-3">
        <button
          type="button"
          class="sync-action"
          :class="ui.button"
          :disabled="checking || confirming"
          @click="confirm(true)"
        >
          <span class="ui-action-label">{{ $t('sync.confirmation.use_local') }}</span></button
        ><button
          type="button"
          class="sync-action"
          :class="ui.button"
          :disabled="checking || confirming"
          @click="confirm(false)"
        >
          <span class="ui-action-label">{{
            state?.localChanges
              ? $t('sync.confirmation.use_sync')
              : $t('sync.confirmation.use_defaults')
          }}</span>
        </button>
      </div>
    </div>
  </section>
</template>
<style scoped>
.sync-notice {
  padding: 8px;
  border-radius: var(--ui-radius);
}
.sync-notice .sync-action .ui-action-label {
  background: transparent;
  color: inherit;
}
@media (forced-colors: active) {
  .sync-notice,
  .sync-notice .sync-action,
  .sync-notice .sync-action:enabled:hover {
    background: Canvas;
    color: CanvasText;
  }
}
</style>
