import { db } from "./db";
import { MAX_RECEIPT_BYTES } from "./receiptDrive";
import { IS_DEV_MODE } from "./mock";
import { isTransactionInSheetScope } from "./transactionScope";
import type { TransactionRecord } from "./types";

export type ReceiptItem = {
  id: string;
  name: string;
  mimeType: string;
  blob?: Blob;
  thumbnail?: Blob;
  driveId?: string;
  status?: "pending" | "uploaded" | "synced" | "error" | "local";
  error?: string;
};

export type ReceiptScope = { userId: string; sheetId: string };
export type StoredReceipt = ReceiptItem & ReceiptScope & {
  transactionId: string;
  status: NonNullable<ReceiptItem["status"]>;
  position?: number;
  removed?: boolean;
  uploadComplete?: boolean;
};

export type ReceiptKey = [string, string, string, string];
export function receiptKey(item: StoredReceipt): ReceiptKey {
  return [item.userId, item.sheetId, item.transactionId, item.id];
}

export class ReceiptStorageError extends Error {
  constructor(cause: unknown) {
    super("Couldn’t save your receipts. Check device storage or remove an attachment and try again.", { cause });
  }
}

export type ReceiptChanges = ReceiptScope & {
  added: ReceiptItem[];
  removed: Pick<ReceiptItem, "id" | "driveId">[];
};

export function transactionReceipts(scope: ReceiptScope, transactionId: string) {
  return db.receipts
    .where("[userId+sheetId+transactionId]")
    .equals([scope.userId, scope.sheetId, transactionId]);
}

export function orderedReceipts(rows: StoredReceipt[]) {
  return rows.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

// The Sheet is authoritative for linked files. Overlay unsynced changes and
// reuse the local thumbnail when the link was created on this device.
export function mergeReceipts(
  driveIds: readonly string[],
  local: readonly StoredReceipt[],
): ReceiptItem[] {
  const items: ReceiptItem[] = [];
  for (const driveId of driveIds) {
    const cached = local.find((item) => item.driveId === driveId);
    if (cached?.removed) continue;
    items.push(cached ?? {
      id: `drive-${driveId}`,
      name: `Receipt ${items.length + 1}`,
      mimeType: "",
      driveId,
      status: "synced",
    });
  }
  for (const item of orderedReceipts([...local])) {
    if (!item.removed && item.status !== "synced" &&
        (!item.driveId || !driveIds.includes(item.driveId))) {
      items.push(item);
    }
  }
  return items;
}

// Call inside the transaction write so a storage failure cannot leave a
// successful-looking transaction with a silently discarded receipt.
export async function saveReceiptChanges(record: TransactionRecord, changes: ReceiptChanges) {
  const { userId, sheetId, added, removed } = changes;
  if (!isTransactionInSheetScope(record, sheetId, userId)) {
    throw new Error("Receipt belongs to a different workspace.");
  }
  const scope = { userId, sheetId, transactionId: record.id };
  const localOnly = IS_DEV_MODE || userId.startsWith("local-user:");
  const stored = await transactionReceipts(scope, record.id).toArray();
  for (const old of removed) {
    const current = stored.find(
      (item) => item.id === old.id || (old.driveId && item.driveId === old.driveId),
    );
    const driveId = current?.driveId ?? old.driveId;
    if (driveId && !localOnly) {
      // A timed-out link operation may have succeeded. Keep the unlink request
      // until a fresh read confirms the link is gone, never trash the Drive file.
      await db.receipts.put({
        ...scope,
        id: current?.id ?? old.id,
        driveId,
        name: "Receipt",
        mimeType: "",
        status: "pending",
        removed: true,
      });
    } else if (current) {
      await db.receipts.delete(receiptKey(current));
    }
  }
  let position = Math.max(0, ...stored.map((item) => item.position ?? 0));
  for (const { id, name, mimeType, blob, thumbnail } of added) {
    if (!blob || !blob.size || blob.size > MAX_RECEIPT_BYTES || blob.type !== mimeType ||
        !["image/jpeg", "application/pdf"].includes(mimeType)) {
      throw new Error("Choose a valid receipt photo or PDF.");
    }
    await db.receipts.put({
      ...scope, id, name, mimeType, blob, thumbnail, position: ++position,
      status: localOnly ? "local" : "pending",
    });
  }
}

export async function clearTransactionReceipts(record: TransactionRecord) {
  const { targetUserId: userId, targetSheetId: sheetId } = record;
  if (userId && sheetId) {
    await transactionReceipts({ userId, sheetId }, record.id).delete();
  }
}

export async function deleteLocalTransaction(record: TransactionRecord) {
  await db.transaction("rw", db.transactions, db.receipts, async () => {
    await clearTransactionReceipts(record);
    await db.transactions.delete(record.id);
  });
}
