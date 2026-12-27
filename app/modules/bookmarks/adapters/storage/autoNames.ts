import type { DialDatabase } from '../../../../common/infrastructure/database';
import type { AutoNamesPort } from '../../services/interfaces';
import type { AutoNameTicket } from '../../entities/models';
export class AutoNameStore implements AutoNamesPort {
  constructor(private db: DialDatabase) {}
  get(id: string) {
    return this.db.autoNames.get(id);
  }
  async put(value: AutoNameTicket) {
    await this.db.autoNames.put(value);
  }
  async replaceIfCurrent(id: string, token: string | undefined, replacement?: AutoNameTicket) {
    await this.db.transaction('rw', this.db.autoNames, async () => {
      // A later edit or a native change may already have replaced the pending ticket.
      if ((await this.db.autoNames.get(id))?.token !== token) return;
      if (replacement) await this.db.autoNames.put(replacement);
      else await this.db.autoNames.delete(id);
    });
  }
  async delete(id: string) {
    await this.db.autoNames.delete(id);
  }
  async tokens() {
    return new Map(
      (await this.db.autoNames.toArray()).map(({ bookmarkId, token }) => [bookmarkId, token]),
    );
  }
  async removeMissing(liveIds: ReadonlySet<string>, previous: ReadonlyMap<string, string>) {
    const missing = [...previous.keys()].filter((id) => !liveIds.has(id));
    if (!missing.length) return;
    // Never delete tickets created or replaced while reading the browser tree.
    await this.db.autoNames
      .where('bookmarkId')
      .anyOf(missing)
      .filter((row) => previous.get(row.bookmarkId) === row.token)
      .delete();
  }
  async clear() {
    await this.db.autoNames.clear();
  }
  async invalidate(id: string, change: { url?: string; title?: string }) {
    await this.db.transaction('rw', this.db.autoNames, async () => {
      const marker = await this.db.autoNames.get(id);
      if (
        marker?.pendingEdit &&
        (marker.pendingEdit.url || marker.pendingEdit.title) &&
        (change.url === undefined ||
          change.url === marker.url ||
          (marker.pendingEdit.url && change.url === marker.pendingEdit.previousUrl)) &&
        (change.title === undefined ||
          change.title === new URL(marker.url).hostname ||
          (marker.pendingEdit.title && change.title === marker.pendingEdit.previousTitle))
      ) {
        // Firefox may split fields; Chrome may first report the new title with
        // the previous URL. Consume only fields that reached their final value.
        const pendingEdit = {
          ...marker.pendingEdit,
          url: marker.pendingEdit.url && change.url !== marker.url,
          title: marker.pendingEdit.title && change.title !== new URL(marker.url).hostname,
        };
        await this.db.autoNames.update(id, { pendingEdit });
      } else await this.db.autoNames.delete(id);
    });
  }
}
