import type { browser } from 'wxt/browser';
import type { SyncInfo } from '../../entities/sync';
export interface AccountStatusApi {
  identity?: Pick<typeof browser.identity, 'getProfileUserInfo'>;
  permissions: Pick<typeof browser.permissions, 'contains'>;
}
async function profile(api: AccountStatusApi) {
  if (
    !api.identity?.getProfileUserInfo ||
    !(await api.permissions.contains({ permissions: ['identity.email'] }))
  )
    return null;
  return api.identity.getProfileUserInfo({ accountStatus: 'SYNC' });
}

export async function syncStatus(
  api: AccountStatusApi,
  firefox = import.meta.env.BROWSER === 'firefox',
): Promise<SyncInfo> {
  if (firefox) return { status: 'unavailable', email: '', scope: 'firefox-profile' };
  try {
    const info = await profile(api);
    if (typeof info?.id === 'string') {
      if (!info.id) return { status: 'disabled', email: '', scope: 'signed-out' };
      const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode('speed-dial-sync:' + info.id),
      );
      const scope = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      const email =
        typeof info.email === 'string' && info.email.length <= 254 ? info.email.trim() : '';
      return { status: 'enabled', email, scope };
    }
  } catch {
    // Identity can be unavailable while the browser changes accounts.
  }
  return { status: 'unknown', email: '', scope: null };
}

export async function syncAccountScope(api: AccountStatusApi, firefox?: boolean) {
  return (await syncStatus(api, firefox)).scope;
}
