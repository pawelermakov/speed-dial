import { describe, expect, it, vi } from 'vitest';
import { BookmarkCaptureService } from '../../../modules/bookmarks/services/capture';
import type {
  IBookmarkActions,
  CaptureResult,
} from '../../../modules/bookmarks/services/interfaces';

function fixture() {
  const expected = { id: '1', title: 'Original', url: 'https://example.com' };
  const source = { bookmark: vi.fn().mockResolvedValue(expected) };
  const saved = vi.fn();
  const actions: Pick<IBookmarkActions, 'autoNameTicket' | 'cache' | 'applyCapturedTitle'> = {
    autoNameTicket: vi.fn(),
    cache: vi.fn<IBookmarkActions['cache']>(async function (
      this: typeof actions,
      id,
      url,
      kind,
      load,
      node,
    ) {
      expect(this).toBe(actions);
      const blob = typeof load === 'function' ? await load() : load;
      if (!blob) return false;
      saved(id, url, kind, blob, node);
      return true;
    }),
    applyCapturedTitle: vi.fn().mockResolvedValue(undefined),
  };
  const request = vi.fn<(url: string) => Promise<CaptureResult>>();
  const client = { requestThumbnail: request, dispose: vi.fn() };
  const faviconBlob = vi.fn().mockResolvedValue(new Blob(['icon']));
  const completion = { refresh: vi.fn(), announce: vi.fn() };
  const service = new BookmarkCaptureService({
    source,
    actions,
    client,
    faviconBlob,
    error: (reason) => new Error(typeof reason === 'object' && 'key' in reason ? reason.key : ''),
  });
  return { service, source, actions, saved, request, client, faviconBlob, completion, expected };
}

describe('capture service', () => {
  it('uses the source and actions directly while preserving their method receivers', async () => {
    const { service, source, saved, request, faviconBlob, completion, expected } = fixture();
    source.bookmark.mockImplementation(async function (this: typeof source) {
      expect(this).toBe(source);
      return expected;
    });
    request.mockResolvedValue({ title: 'Captured', favicon: '', thumbnail: new Blob(['image']) });
    faviconBlob.mockResolvedValue(null);
    await service.updateImages('1', expected.url, completion);
    expect(request).toHaveBeenCalledTimes(1);
    expect(saved).toHaveBeenCalledWith('1', expected.url, 'thumbnail', expect.any(Blob), expected);
    expect(completion.refresh).toHaveBeenCalledTimes(1);
    expect(completion.announce).toHaveBeenCalledTimes(1);
  });
  it('publishes the fallback icon before reporting a failed capture', async () => {
    const { service, actions, saved, request, completion, expected } = fixture();
    const failure = new Error('capture failed');
    request.mockRejectedValue(failure);
    await expect(service.updateImages('1', expected.url, completion)).rejects.toBe(failure);
    expect(saved).toHaveBeenCalledWith('1', expected.url, 'favicon', expect.any(Blob), expected);
    expect(completion.refresh).toHaveBeenCalledTimes(1);
    expect(completion.announce).toHaveBeenCalledTimes(1);
    expect(actions.applyCapturedTitle).not.toHaveBeenCalled();
  });

  it('does not report success or change the title when reset invalidates the capture', async () => {
    const { service, actions, completion, expected } = fixture();
    vi.mocked(actions.cache).mockResolvedValue(false);
    await expect(service.updateImages('1', expected.url, completion)).rejects.toThrow(
      'capture.errors.canceled_or_timed_out',
    );
    expect(actions.applyCapturedTitle).not.toHaveBeenCalled();
    expect(completion.refresh).not.toHaveBeenCalled();
    expect(completion.announce).not.toHaveBeenCalled();
  });

  it('does not write or publish a result received after disposal', async () => {
    const { service, actions, saved, request, faviconBlob, completion, expected } = fixture();
    let finish!: (value: CaptureResult) => void;
    request.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    faviconBlob.mockResolvedValue(null);
    const operation = service.updateImages('1', expected.url, completion);
    const cancelled = expect(operation).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    service.dispose();
    finish({ title: 'Late', favicon: '', thumbnail: new Blob(['image']) });
    await cancelled;
    expect(saved).not.toHaveBeenCalled();
    expect(actions.applyCapturedTitle).not.toHaveBeenCalled();
    expect(completion.refresh).not.toHaveBeenCalled();
    expect(completion.announce).not.toHaveBeenCalled();
  });

  it('prepares the bookmark itself and rejects changed URLs before issuing requests', async () => {
    const { service, request, faviconBlob, completion } = fixture();
    await expect(service.updateImages('1', 'https://changed.example', completion)).rejects.toThrow(
      'bookmarks.errors.url_changed',
    );
    expect(request).not.toHaveBeenCalled();
    expect(faviconBlob).not.toHaveBeenCalled();
  });

  it('does not start capture if disposed while preparing the bookmark', async () => {
    const { service, actions, request, client, completion, expected } = fixture();
    let finish!: () => void;
    vi.mocked(actions.autoNameTicket).mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve(undefined);
      }),
    );
    const operation = service.updateImages('1', expected.url, completion);
    const cancelled = expect(operation).rejects.toMatchObject({ name: 'AbortError' });
    service.dispose();
    service.dispose();
    finish();
    await cancelled;
    await expect(service.updateImages('1', expected.url, completion)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(request).not.toHaveBeenCalled();
    expect(client.dispose).toHaveBeenCalledTimes(1);
  });
});
