import type { browser } from 'wxt/browser';
import type { DataLock } from '../../../common/infrastructure/browser/interfaces';
import { pendingRootKey } from '../../../common/helpers/rootSelection';
import { SettingsSync } from '../services/sync';
import { parseSettingsSyncMessage } from './api/syncMessages';
import { syncAccountScope } from './api/syncAccountStatus';

export function startSettingsSync(api: typeof browser, lock: DataLock) {
  let disposed = false;
  const cleanups: Array<() => void> = [];
  const firefox = import.meta.env.BROWSER === 'firefox';
  const coordinator = new SettingsSync({
    local: api.storage.local,
    sync: api.storage.sync,
    tree: () => api.bookmarks.getTree(),
    lock,
    account: () => syncAccountScope(api, firefox),
  });
  const ready = Promise.resolve()
    .then(() => {
      if (!disposed) return coordinator.initialize();
    })
    .catch(() => {});
  const onMessage: Parameters<typeof api.runtime.onMessage.addListener>[0] = (message, sender) => {
    if (disposed) return;
    if (
      sender.id !== api.runtime.id ||
      !sender.url?.startsWith(api.runtime.getURL('/newtab.html')) ||
      message?.type !== 'settings-sync'
    )
      return;
    const request = parseSettingsSyncMessage(message);
    if (!request) return;
    const task = async () => {
      await ready;
      if (disposed) return;
      switch (request.action) {
        case 'initialize':
          await coordinator.retry();
          return;
        case 'patch':
          coordinator.changed();
          return;
        case 'folder':
          await coordinator.resumeSelectedFolder();
          return;
        // Accept the flush before waiting for rate limiting. The background owns
        // the write, so a settings panel can close immediately after local save.
        case 'flush':
          void coordinator.flush().catch(() => {});
          return;
        case 'retry':
          await coordinator.retry();
          return;
        case 'confirm':
          if (await coordinator.confirmLocal(request.value))
            void coordinator.flush().catch(() => {});
          else await coordinator.retry();
          return;
      }
    };
    return task().then(() => ({ ok: true }));
  };
  api.runtime.onMessage.addListener(onMessage);
  cleanups.push(() => api.runtime.onMessage.removeListener(onMessage));
  const onStorageChanged: Parameters<typeof api.storage.onChanged.addListener>[0] = (
    changes,
    area,
  ) => {
    if (disposed) return;
    if (area === 'local' && changes[pendingRootKey]?.newValue)
      void ready
        .then(() => {
          if (!disposed) return coordinator.resumeSelectedFolder();
        })
        .catch(() => {});
    if (area === 'sync')
      void ready
        .then(() => {
          if (!disposed) return coordinator.remote(changes);
        })
        .catch(() => {});
  };
  api.storage.onChanged.addListener(onStorageChanged);
  cleanups.push(() => api.storage.onChanged.removeListener(onStorageChanged));
  const events = [
    api.bookmarks.onCreated,
    api.bookmarks.onRemoved,
    api.bookmarks.onChanged,
    api.bookmarks.onMoved,
    api.bookmarks.onImportEnded,
  ];
  for (const event of events) {
    const listener = (id?: unknown) => {
      void ready
        .then(() => {
          if (!disposed)
            return coordinator.bookmarksChanged(typeof id === 'string' ? id : undefined);
        })
        .catch(() => {});
    };
    event?.addListener(listener);
    cleanups.push(() => event?.removeListener(listener));
  }
  const signInChanged = () => {
    if (!disposed) void coordinator.accountChanged().catch(() => {});
  };
  if (!firefox) {
    api.identity?.onSignInChanged?.addListener(signInChanged);
    cleanups.push(() => api.identity?.onSignInChanged?.removeListener(signInChanged));
  }
  const activated = () => {
    void ready
      .then(() => {
        if (!disposed) return coordinator.retry();
      })
      .catch(() => {});
  };
  api.tabs.onActivated.addListener(activated);
  cleanups.push(() => api.tabs.onActivated.removeListener(activated));
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      cleanups.forEach((cleanup) => cleanup());
      coordinator.dispose();
    },
  };
}
