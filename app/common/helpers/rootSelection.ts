export const pendingRootKey = 'settingsSyncPendingRoot.v1';

export interface PendingRootSelection {
  id: string;
  token: string;
  scope: string | null;
  fillOnly?: boolean;
}
