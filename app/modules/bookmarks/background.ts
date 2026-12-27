import type { browser as Browser } from 'wxt/browser';
import type { DialDatabase } from '../../common/infrastructure/database';
import type { DataLock } from '../../common/infrastructure/browser/interfaces';
import { createLazyLoader } from '../../common/helpers/lazy';
import { message as messageText } from '../../common/i18n/messages';
import type { CaptureHandler } from './services/interfaces';
import type { CaptureRequest, CaptureResponse } from './entities/capture';
import { AutoNameStore } from './adapters/storage/autoNames';
import { BookmarkAssetStore } from './adapters/storage/assets';
import { createCaptureQueue } from './adapters/api/browserCapture';

export function New({
  browser,
  database: db,
  lock,
  loadCapture = () => Promise.resolve(createCaptureQueue()),
}: {
  browser: typeof Browser;
  database: DialDatabase;
  lock: DataLock;
  loadCapture?: () => Promise<CaptureHandler>;
}) {
  const autoNames = new AutoNameStore(db);
  const assets = new BookmarkAssetStore(db);
  const capture = createLazyLoader(loadCapture);
  const connections = new Set<() => void>();
  let disposed = false;
  const changed: Parameters<typeof browser.bookmarks.onChanged.addListener>[0] = (id, change) => {
    void autoNames.invalidate(id, change).catch(() => {});
    if (change.url === undefined) return;
    void lock(async () => {
      if (disposed) return;
      // The latest native URL may already be newer than this event.
      const [current] = await browser.bookmarks.get(id);
      if (!disposed && current?.url) await assets.remove(id, current.url);
    }).catch(() => {});
  };
  // Firefox can omit descendants from a folder removal event. Share the tree
  // read with image cleanup and reconcile old tickets once on extension update.
  const prune = async (images: boolean) => {
    const tokens = await autoNames.tokens().catch(() => new Map<string, string>());
    if (disposed || (!images && !tokens.size)) return;
    const tree = await browser.bookmarks.getTree();
    if (disposed || !tree.length) return;
    const liveIds = new Set<string>();
    const visit = (item: (typeof tree)[number]) => {
      if (item.url) liveIds.add(item.id);
      item.children?.forEach(visit);
    };
    tree.forEach(visit);
    await Promise.allSettled([
      autoNames.removeMissing(liveIds, tokens),
      images && assets.removeMissing(liveIds),
    ]);
  };
  const installed: Parameters<typeof browser.runtime.onInstalled.addListener>[0] = ({ reason }) => {
    if (reason === 'update') void lock(() => prune(false)).catch(() => {});
  };
  const removed: Parameters<typeof browser.bookmarks.onRemoved.addListener>[0] = (_id, info) => {
    const clean = (node: typeof info.node) => {
      void autoNames.delete(node.id).catch(() => {});
      node.children?.forEach(clean);
    };
    clean(info.node);
    void lock(async () => {
      if (disposed) return;
      const node = info.node;
      if (node.url) {
        await assets.remove(node.id);
        return;
      }
      await prune(true);
    }).catch(() => {});
  };
  const connected: Parameters<typeof browser.runtime.onConnect.addListener>[0] = (port) => {
    if (
      disposed ||
      port.name !== 'speed-dial-capture' ||
      port.sender?.id !== browser.runtime.id ||
      !port.sender.url?.startsWith(browser.runtime.getURL('/newtab.html'))
    )
      return;
    const cancellation = new AbortController();
    let received = false;
    const disconnect = () => {
      cancellation.abort();
      port.onDisconnect.removeListener(disconnect);
      port.onMessage.removeListener(onMessage);
      connections.delete(disconnect);
    };
    const onMessage = (message: unknown) => {
      if (disposed || cancellation.signal.aborted || !message || typeof message !== 'object')
        return;
      const request = message as CaptureRequest;
      if (
        received ||
        request.type !== 'capture' ||
        typeof request.requestId !== 'string' ||
        request.requestId.length > 100 ||
        typeof request.url !== 'string' ||
        port.sender?.tab?.id === undefined
      )
        return;
      received = true;
      const originTab = port.sender.tab.id;
      const reply = (response: CaptureResponse) => {
        if (!cancellation.signal.aborted && !disposed) {
          try {
            port.postMessage(response);
          } catch {
            disconnect();
          }
        }
      };
      void capture
        .get()
        .then(async (execute) => {
          if (cancellation.signal.aborted || disposed) return;
          reply(await execute(request, originTab, cancellation.signal));
        })
        .catch(() => {
          reply({
            requestId: request.requestId,
            error: messageText('capture.errors.background_interrupted'),
          });
        });
    };
    connections.add(disconnect);
    port.onDisconnect.addListener(disconnect);
    port.onMessage.addListener(onMessage);
  };
  browser.bookmarks.onChanged.addListener(changed);
  browser.bookmarks.onRemoved.addListener(removed);
  browser.runtime.onInstalled.addListener(installed);
  browser.runtime.onConnect.addListener(connected);
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      browser.bookmarks.onChanged.removeListener(changed);
      browser.bookmarks.onRemoved.removeListener(removed);
      browser.runtime.onInstalled.removeListener(installed);
      browser.runtime.onConnect.removeListener(connected);
      for (const disconnect of [...connections]) disconnect();
      capture.dispose();
    },
  };
}
