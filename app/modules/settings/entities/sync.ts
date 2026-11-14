import type { MessageText } from '../../../common/i18n/contracts';
import type { Settings } from './models';
export interface SyncState {
  error: MessageText;
  folder: MessageText;
  confirm: boolean;
}
export const syncStateKey = 'settingsSyncState';
export const outboxKey = 'settingsSyncOutbox.v1';
export const lastKnownScopeKey = 'settingsSyncLastKnownScope.v1';
export interface SettingsOutbox {
  scope: string | null;
  patch: Partial<Settings>;
}
export type SyncStatus = 'enabled' | 'disabled' | 'unknown' | 'unavailable';
export interface SyncInfo {
  status: SyncStatus;
  email: string;
}
