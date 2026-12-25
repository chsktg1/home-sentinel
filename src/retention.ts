/** Decides which events to delete. Pure: the store does the deleting. */
export interface RetentionPolicy {
  maxDays: number;
  /** Decimal gigabytes (1 GB = 1,000,000,000 bytes), as printed on drives. */
  maxGB: number;
}

export interface StoredItem {
  id: string;
  timestamp: string;
  bytes: number;
}

export interface Removal extends StoredItem {
  reason: 'age' | 'size';
}

export interface RetentionPlan {
  remove: Removal[];
  keepCount: number;
  bytesBefore: number;
  bytesAfter: number;
}

/** Drop everything past maxDays, then the oldest events until maxGB is met. */
export function planRetention(
  items: readonly StoredItem[],
  policy: RetentionPolicy,
  nowMs: number,
): RetentionPlan {
  const cutoff = nowMs - policy.maxDays * 86_400_000;
  const maxBytes = policy.maxGB * 1e9;
  const oldestFirst = [...items].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  const remove: Removal[] = [];
  const recent: StoredItem[] = [];
  for (const item of oldestFirst) {
    if (Date.parse(item.timestamp) < cutoff) remove.push({ ...item, reason: 'age' });
    else recent.push(item);
  }

  const bytesBefore = items.reduce((sum, item) => sum + item.bytes, 0);
  let bytesAfter = recent.reduce((sum, item) => sum + item.bytes, 0);
  let keepFrom = 0;
  while (bytesAfter > maxBytes && keepFrom < recent.length) {
    const item = recent[keepFrom++]!;
    bytesAfter -= item.bytes;
    remove.push({ ...item, reason: 'size' });
  }
  return { remove, keepCount: recent.length - keepFrom, bytesBefore, bytesAfter };
}
