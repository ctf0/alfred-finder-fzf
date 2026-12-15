import { classifyKind, KIND_GROUPS, type KindId } from "./kinds";

export interface KindBucket<T> {
  id: KindId;
  title: string;
  rows: T[];
}

/**
 * Buckets rows by kind in KIND_GROUPS display order.
 * Parent (`..`) rows are excluded. Rows keep their incoming order inside each bucket,
 * and empty buckets are omitted.
 */
export function groupByKind<T extends { name: string; isDirectory: boolean; isParent?: boolean }>(
  rows: T[],
): KindBucket<T>[] {
  const buckets = new Map<KindId, T[]>();
  for (const row of rows) {
    if (row.isParent) continue;
    const kind = classifyKind(row.name, row.isDirectory);
    const bucket = buckets.get(kind);
    if (bucket) bucket.push(row);
    else buckets.set(kind, [row]);
  }

  const result: KindBucket<T>[] = [];
  for (const group of KIND_GROUPS) {
    const bucketRows = buckets.get(group.id);
    if (bucketRows && bucketRows.length > 0) result.push({ id: group.id, title: group.title, rows: bucketRows });
  }
  return result;
}
