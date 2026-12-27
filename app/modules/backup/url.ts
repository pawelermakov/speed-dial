import { message } from '../../common/i18n/messages';
import { LocalizedError } from '../../common/i18n/errors';
import { normalizeUrl } from '../../common/helpers/url';

const chromiumPages = new Set(['bookmarks', 'downloads', 'extensions', 'history', 'settings']);
const firefoxPages = new Set(['addons', 'config', 'downloads', 'preferences', 'support']);

export function isWebBookmarkUrl(url: string) {
  return /^https?:\/\//i.test(url);
}

export function backupBookmarkUrl(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z][a-z\d+.-]*:/i.test(value) || isWebBookmarkUrl(value))
    return normalizeUrl(value);
  // eslint-disable-next-line no-control-regex -- Do not let URL parsing hide control characters.
  if (value === value.trim() && !/[\u0000-\u0020\u007f\\]/.test(value)) {
    const url = URL.parse(value);
    if (url && !url.username && !url.password && !url.port) {
      if (
        url.protocol === 'chrome:' &&
        /^chrome:\/\//i.test(value) &&
        chromiumPages.has(url.hostname.toLowerCase())
      ) {
        // Match the form returned by bookmarks.create before looking for duplicates.
        url.hostname = url.hostname.toLowerCase();
        if (!url.pathname) url.pathname = '/';
        return url.href;
      }
      if (
        (url.protocol === 'about:' && firefoxPages.has(url.pathname.toLowerCase())) ||
        (url.protocol === 'file:' && /^file:\/\/\/[^/]/i.test(value) && !url.hostname)
      )
        return value;
    }
  }
  throw new LocalizedError(message('backup.validation.unsupported_bookmark_url'));
}
