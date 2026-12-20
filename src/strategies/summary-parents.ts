import { isIdList } from './settle-summaries.js';

interface Listed {
  id: string;
  level: number;
  sourceIds: readonly string[];
  parentId?: string | null;
  mergedInto?: string | null;
}

/**
 * A stored list of summaries, each with its parent on it.
 *
 * A merge stores its new summary, which lists its sources, and leaves the
 * sources as they are stored: writing one again, text and all, for its
 * parent's name alone would repeat it. So a summary stored with no parent has
 * the one a level up that lists it, where exactly one does. A parent that the
 * entry names itself stands, as in a store an earlier version wrote. This is
 * the rule by which a load repairs a missing pointer (settleStoredSummaries),
 * so a version from before this one repairs such a store when it opens it.
 *
 * A summary stored more than once is left as it is: the copy that names its
 * parent is the one a load keeps, and giving every copy the parent would hide
 * which one that was.
 *
 * What it is given isn't changed. A value that isn't a list comes back as is.
 */
export function withParents<T>(stored: T): T {
  if (!Array.isArray(stored)) return stored;
  // By the level and id of the summary listed: its parent, or null where two list it.
  const parents = new Map<string, string | null>();
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const entry of stored as Array<Listed | null>) {
    if (!entry) continue;
    (seen.has(entry.id) ? repeated : seen).add(entry.id);
    if (!(entry.level > 1) || !isIdList(entry.sourceIds)) continue;
    for (const id of entry.sourceIds) {
      const key = `${entry.level - 1} ${id}`;
      const other = parents.get(key);
      parents.set(key, other === undefined || other === entry.id ? entry.id : null);
    }
  }
  if (parents.size === 0) return stored;
  return (stored as Array<Listed | null>).map((entry) => {
    if (!entry || entry.parentId != null || entry.mergedInto != null || repeated.has(entry.id)) return entry;
    const parent = parents.get(`${entry.level} ${entry.id}`);
    return parent ? { ...entry, mergedInto: parent } : entry;
  }) as T;
}

/** Whether the stored list, read with or without withParents, gives `child` the parent `parentId` with nothing more written. */
export function listGivesParent(stored: unknown, child: Listed, parentId: string): boolean {
  if (!Array.isArray(stored)) return false;
  let copies = 0;
  let listed = false;
  for (const entry of stored as Array<Listed | null>) {
    if (!entry) continue;
    if (entry.id === child.id) {
      copies++;
      if (entry.parentId != null || (entry.mergedInto != null && entry.mergedInto !== parentId)) return false;
    }
    if (entry.level !== child.level + 1 || !isIdList(entry.sourceIds) || !entry.sourceIds.includes(child.id)) continue;
    if (entry.id !== parentId) return false;
    listed = true;
  }
  return listed && copies === 1;
}
