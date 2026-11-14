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

export async function syncAccountScope(
  api: AccountStatusApi,
  firefox = import.meta.env.BROWSER === 'firefox',
): Promise<string | null> {
  if (firefox) return 'firefox-profile';
  try {
    const info = await profile(api);
    if (typeof info?.id !== 'string') return null;
    if (!info.id) return 'signed-out';
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode('speed-dial-sync:' + info.id),
    );
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
      '',
    );
  } catch {
    return null;
  }
}

export async function syncStatus(
  api: AccountStatusApi,
  firefox = import.meta.env.BROWSER === 'firefox',
): Promise<SyncInfo> {
  if (firefox) return { status: 'unavailable', email: '' };
  try {
    const info = await profile(api);
    if (typeof info?.id !== 'string') return { status: 'unknown', email: '' };
    return info.id
      ? {
          status: 'enabled',
          email:
            typeof info.email === 'string' && info.email.length <= 254 ? info.email.trim() : '',
        }
      : { status: 'disabled', email: '' };
  } catch {
    return { status: 'unknown', email: '' };
  }
}
