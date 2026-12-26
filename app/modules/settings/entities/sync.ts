import type { MessageText } from '../../../common/i18n/contracts';
import type { Settings } from './models';
export interface SyncState {
  error: MessageText;
  folder: MessageText;
  confirm: boolean;
  // Local changes made without an account may overwrite values already in Sync.
  localChanges?: boolean;
  scope: string | null;
  // Only a temporary Identity outage may resume a previously verified account.
  resumeScope?: string | null;
}
export const syncStateKey = 'settingsSyncState';
export const outboxKey = 'settingsSyncOutbox.v1';
export const unassignedOutboxKey = 'settingsSyncUnassigned.v1';
export const lastKnownScopeKey = 'settingsSyncLastKnownScope.v1';
export interface SettingsOutbox {
  scope: string | null;
  patch: Partial<Settings>;
  // Values proposed for missing fields must yield to a later Sync delivery.
  fillOnly?: (keyof Settings)[];
}
export type SyncStatus = 'enabled' | 'disabled' | 'unknown' | 'unavailable';
export interface SyncInfo {
  status: SyncStatus;
  email: string;
  scope: string | null;
}
