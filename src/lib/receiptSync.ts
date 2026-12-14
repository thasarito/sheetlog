import { db } from "./db";
import { updateReceiptLinks } from "./google";
import { generateReceiptDriveId, uploadReceipt } from "./receiptDrive";
import {
  orderedReceipts,
  receiptKey,
  type ReceiptScope,
  type StoredReceipt,
  transactionReceipts,
} from "./receipts";
import { withSheetMutationLock } from "./sheetMutationLock";
import { isTransactionInSheetScope } from "./transactionScope";

type SyncTarget = ReceiptScope & {
  token: string;
  isCurrent: () => boolean;
};

function needsSync(item: StoredReceipt) {
  return item.status !== "synced" && item.status !== "local";
}

async function ready(target: SyncTarget, transactionId: string) {
  const row = await db.transactions.get(transactionId);
  return target.isCurrent() && row?.status === "synced" && !row.deleteIntent &&
    isTransactionInSheetScope(row, target.sheetId, target.userId);
}

// Persist the pre-generated ID before sending bytes. Concurrent tabs and
// retries after a lost upload response will use the same Drive file.
async function prepareUpload(target: SyncTarget, item: StoredReceipt) {
  if (item.removed || item.uploadComplete) return;
  const key = receiptKey(item);
  const proposedId = item.driveId ?? await generateReceiptDriveId(target.token);
  const current = await db.transaction("rw", db.receipts, async () => {
    const stored = await db.receipts.get(key);
    if (!stored || stored.removed || stored.uploadComplete || !needsSync(stored)) return;
    const driveId = stored.driveId ?? proposedId;
    await db.receipts.update(key, { driveId, status: "pending", error: undefined });
    return { ...stored, driveId };
  });
  if (!current || !await ready(target, item.transactionId)) return;
  if (!current.blob) throw new Error("Choose the receipt again.");
  await uploadReceipt(target.token, { ...current, blob: current.blob }, item.transactionId);
  await db.transaction("rw", db.receipts, async () => {
    const latest = await db.receipts.get(key);
    if (latest && !latest.removed && needsSync(latest) && latest.driveId === current.driveId) {
      await db.receipts.update(key, { status: "uploaded", uploadComplete: true, error: undefined });
    }
  });
}

async function linkReceipts(target: SyncTarget, transactionId: string) {
  return withSheetMutationLock(target, async (guard) => {
    if (!await ready(target, transactionId)) return false;
    const items = orderedReceipts(await transactionReceipts(target, transactionId).toArray()).filter(needsSync);
    // A replacement keeps the old link intact until its new file is ready.
    if (!items.length || items.some((item) => !item.driveId || (!item.removed && !item.uploadComplete))) {
      return false;
    }
    const add: string[] = [];
    const remove: string[] = [];
    for (const item of items) {
      if (item.driveId) (item.removed ? remove : add).push(item.driveId);
    }
    const assertCurrent = async () => {
      await guard.assertOwnership();
      if (!await ready(target, transactionId)) throw new Error("Receipt sync interrupted.");
    };
    await assertCurrent();
    const receiptDriveIds = await updateReceiptLinks(
      target.token, target.sheetId, transactionId, add, remove, assertCurrent,
    );
    await guard.assertOwnership();
    await db.transaction("rw", db.receipts, db.transactions, async () => {
      if (!await ready(target, transactionId)) return;
      for (const item of items) {
        const key = receiptKey(item);
        const current = await db.receipts.get(key);
        if (!current || current.driveId !== item.driveId || current.removed !== item.removed) continue;
        if (item.removed) {
          await db.receipts.delete(key);
        } else {
          await db.receipts.update(key, { status: "synced", blob: undefined, error: undefined });
        }
      }
      await db.transactions.update(transactionId, {
        receiptDriveIds,
        updatedAt: new Date().toISOString(),
      });
    });
    return true;
  });
}

export async function syncReceipts(target: SyncTarget) {
  const { sheetId, userId } = target;
  const keys = await db.receipts.where("[userId+sheetId+status]")
    .anyOf(["pending", "uploaded", "error"].map((status) => [userId, sheetId, status]))
    .primaryKeys();
  let linked = 0;
  let failed = 0;
  for (const transactionId of new Set(keys.map((key) => key[2]))) {
    if (!target.isCurrent()) break;
    if (!await ready(target, transactionId)) continue;
    const items = orderedReceipts(await transactionReceipts(target, transactionId).toArray()).filter(needsSync);
    let uploading: StoredReceipt | undefined;
    try {
      for (const item of items) {
        if (!target.isCurrent()) break;
        uploading = item;
        await prepareUpload(target, item);
      }
      uploading = undefined;
      if (await linkReceipts(target, transactionId)) linked++;
    } catch (error) {
      if (!target.isCurrent()) break;
      failed++;
      const message = error instanceof Error && !(error instanceof TypeError)
        ? error.message
        : "Receipt sync failed. Check your connection and retry.";
      await db.transaction("rw", db.receipts, async () => {
        for (const item of uploading ? [uploading] : items) {
          const key = receiptKey(item);
          const current = await db.receipts.get(key);
          if (current && needsSync(current) && current.removed === item.removed) {
            await db.receipts.update(key, { status: "error", error: message });
          }
        }
      });
    }
  }
  return { linked, failed };
}
