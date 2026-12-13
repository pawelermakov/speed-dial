import { message } from '../../../common/i18n/messages';
import { abortable } from '../../../common/helpers/abortable';
import type {
  BookmarkCaptureDependencies,
  CaptureCompletion,
  CaptureResult,
  IBookmarkCaptureService,
} from './interfaces';

export class BookmarkCaptureService implements IBookmarkCaptureService {
  private readonly lifetime = new AbortController();
  constructor(private readonly ports: BookmarkCaptureDependencies) {}

  updateImages = (id: string, url: string, completion: CaptureCompletion) =>
    abortable(this.lifetime.signal, async () => {
      const signal = this.lifetime.signal;
      const ticket = await this.ports.actions.autoNameTicket(id);
      const expected = await this.ports.source.bookmark(id);
      signal.throwIfAborted();
      if (expected.url !== url) throw this.ports.error(message('bookmarks.errors.url_changed'));
      let request: Promise<CaptureResult> | undefined;
      const capture = () => {
        signal.throwIfAborted();
        return (request ??= this.ports.client.requestThumbnail(url));
      };
      // Both resources reserve their own version before loading. A fallback
      // favicon cannot race a successful icon from the captured page.
      const [thumbnail, favicon] = await Promise.allSettled([
        this.ports.actions.cache(
          id,
          url,
          'thumbnail',
          async () => {
            const result = await capture();
            return signal.aborted ? null : result.thumbnail;
          },
          expected,
        ),
        this.ports.actions.cache(
          id,
          url,
          'favicon',
          async () => {
            const result = await capture().catch(() => undefined);
            signal.throwIfAborted();
            const icon = result?.favicon
              ? await this.ports.faviconBlob(url, result.favicon).catch(() => null)
              : null;
            signal.throwIfAborted();
            const blob = icon ?? (await this.ports.faviconBlob(url));
            return signal.aborted ? null : blob;
          },
          expected,
        ),
      ]);
      signal.throwIfAborted();
      if (thumbnail.status === 'fulfilled' && thumbnail.value && request)
        await this.ports.actions
          .applyCapturedTitle(id, url, (await request).title, ticket)
          .catch(() => {});
      signal.throwIfAborted();
      if (
        (thumbnail.status === 'fulfilled' && thumbnail.value) ||
        (favicon.status === 'fulfilled' && favicon.value)
      ) {
        await completion.refresh();
        signal.throwIfAborted();
        completion.announce();
      }
      if (thumbnail.status === 'rejected') throw thumbnail.reason;
      if (!thumbnail.value) throw this.ports.error(message('capture.errors.canceled_or_timed_out'));
    });

  dispose = () => {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort(new DOMException('Capture service is disposed', 'AbortError'));
    this.ports.client.dispose();
  };
}
