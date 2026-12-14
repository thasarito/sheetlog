import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db";
import { updateReceiptLinks } from "./google";
import { generateReceiptDriveId, uploadReceipt } from "./receiptDrive";
import {
  deleteLocalTransaction,
  mergeReceipts,
  saveReceiptChanges,
  transactionReceipts,
  type ReceiptItem,
} from "./receipts";
import { syncReceipts } from "./receiptSync";
import type { TransactionRecord } from "./types";

vi.mock("./google", async (original) => ({
  ...await original<typeof import("./google")>(),
  updateReceiptLinks: vi.fn(),
}));
vi.mock("./receiptDrive", async (original) => ({
  ...await original<typeof import("./receiptDrive")>(),
  generateReceiptDriveId: vi.fn(),
  uploadReceipt: vi.fn(),
}));

const scope = { userId: "user", sheetId: "sheet" };
const target = { ...scope, token: "token", isCurrent: () => true };
const row: TransactionRecord = {
  id: "expense", type: "expense", amount: 42, currency: "THB", account: "Cash",
  category: "Food", for: "Me", date: "2026-08-01",
  createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z",
  status: "synced", targetUserId: scope.userId, targetSheetId: scope.sheetId,
};
const photo: ReceiptItem = {
  id: "a", name: "meal.jpg", mimeType: "image/jpeg",
  blob: new Blob(["photo"], { type: "image/jpeg" }), thumbnail: new Blob(["thumbnail"]),
};
const pdf: ReceiptItem = {
  id: "b", name: "bill.pdf", mimeType: "application/pdf",
  blob: new Blob(["%PDF-1.4"], { type: "application/pdf" }),
};
const local = () => transactionReceipts(scope, row.id).toArray();

beforeEach(async () => {
  vi.resetAllMocks();
  let n = 0;
  vi.mocked(generateReceiptDriveId).mockImplementation(async () => `file-${++n}`);
  vi.mocked(updateReceiptLinks).mockImplementation(async (_token, _sheet, _id, added) => added);
  await db.transactions.put(row);
});
afterEach(async () => {
  await db.transactions.clear();
  await db.receipts.clear();
  await db.settings.clear();
});

describe("receipt queue", () => {
  it("saves full files separately, waits for the transaction, links once and keeps only previews", async () => {
    await db.transactions.update(row.id, { status: "pending" });
    await saveReceiptChanges(row, { ...scope, added: [photo, pdf], removed: [] });
    expect(await syncReceipts(target)).toEqual({ linked: 0, failed: 0 });
    expect(generateReceiptDriveId).not.toHaveBeenCalled();
    await db.transactions.update(row.id, { status: "synced" });
    expect(await syncReceipts(target)).toEqual({ linked: 1, failed: 0 });
    expect(uploadReceipt).toHaveBeenCalledTimes(2);
    expect(updateReceiptLinks).toHaveBeenCalledWith("token", "sheet", "expense",
      ["file-1", "file-2"], [], expect.any(Function));
    expect(await db.transactions.get(row.id)).toMatchObject({ receiptDriveIds: ["file-1", "file-2"] });
    const cached = await local();
    expect(cached[0].thumbnail).toBeDefined();
    expect(cached.every((item) => item.status === "synced" && !item.blob)).toBe(true);
    expect(mergeReceipts(["file-1", "other-device"], cached).map((item) => item.driveId))
      .toEqual(["file-1", "other-device"]);
    await syncReceipts(target);
    expect(updateReceiptLinks).toHaveBeenCalledOnce();
  });

  it("preserves selection order when the next page has an earlier ID", async () => {
    await saveReceiptChanges(row, { ...scope, added: [{ ...photo, id: "z" }, { ...pdf, id: "a" }], removed: [] });
    expect(mergeReceipts([], await local()).map((item) => item.id)).toEqual(["z", "a"]);
    await syncReceipts(target);
    expect(vi.mocked(uploadReceipt).mock.calls.map(([, item]) => item.id)).toEqual(["z", "a"]);
  });

  it("uses the durable ID on a lost upload response and only retries linking after a Sheet failure", async () => {
    await saveReceiptChanges(row, { ...scope, added: [photo], removed: [] });
    vi.mocked(uploadReceipt).mockRejectedValueOnce(new TypeError("network"));
    vi.mocked(updateReceiptLinks).mockRejectedValueOnce(new Error("Column O in use"));
    expect((await syncReceipts(target)).failed).toBe(1);
    expect((await local())[0]).toMatchObject({ driveId: "file-1", status: "error" });
    expect(updateReceiptLinks).not.toHaveBeenCalled();
    expect((await syncReceipts(target)).failed).toBe(1);
    const [failed] = await local();
    expect(failed).toMatchObject({ driveId: "file-1", uploadComplete: true, error: "Column O in use" });
    expect(failed.blob).toBeDefined();
    expect((await syncReceipts(target)).linked).toBe(1);
    expect(generateReceiptDriveId).toHaveBeenCalledOnce();
    expect(vi.mocked(uploadReceipt).mock.calls.map(([, item]) => item.driveId)).toEqual(["file-1", "file-1"]);
    expect(updateReceiptLinks).toHaveBeenCalledTimes(2);
  });

  it("never uploads local-only, unverified, deleted, or other workspace receipts", async () => {
    const localScope = { userId: "local-user:1", sheetId: "local-workspace:1" };
    await saveReceiptChanges({ ...row, targetUserId: localScope.userId, targetSheetId: localScope.sheetId },
      { ...localScope, added: [photo], removed: [] });
    expect((await transactionReceipts(localScope, row.id).first())?.status).toBe("local");
    await expect(saveReceiptChanges(row, { ...localScope, added: [pdf], removed: [] })).rejects.toThrow("workspace");
    await saveReceiptChanges(row, { ...scope, added: [photo], removed: [] });
    await syncReceipts({ ...target, userId: "someone-else" });
    await syncReceipts({ ...target, sheetId: "other" });
    await db.transactions.update(row.id, { targetUserId: undefined });
    await syncReceipts(target);
    await db.transactions.update(row.id, { targetUserId: scope.userId, deleteIntent: true });
    await syncReceipts(target);
    await deleteLocalTransaction(row);
    await syncReceipts(target);
    expect(generateReceiptDriveId).not.toHaveBeenCalled();
    expect(await local()).toEqual([]);
    expect(await db.receipts.count()).toBe(1);
  });

  it("cannot resurrect a deleted receipt when an upload completes late", async () => {
    await saveReceiptChanges(row, { ...scope, added: [photo], removed: [] });
    vi.mocked(uploadReceipt).mockImplementationOnce(() => deleteLocalTransaction(row));
    await syncReceipts(target);
    expect(await local()).toEqual([]);
    expect(updateReceiptLinks).not.toHaveBeenCalled();
  });

  it("stops before any Sheet write when the active account changes", async () => {
    let current = true;
    await saveReceiptChanges(row, { ...scope, added: [pdf], removed: [] });
    vi.mocked(uploadReceipt).mockImplementationOnce(async () => { current = false; });
    await syncReceipts({ ...target, isCurrent: () => current });
    expect(updateReceiptLinks).not.toHaveBeenCalled();
    await syncReceipts(target);
    expect(uploadReceipt).toHaveBeenCalledOnce();
    expect(updateReceiptLinks).toHaveBeenCalledOnce();
  });

  it("keeps the existing link until all replacements upload, and can retry removing a final link", async () => {
    const removed = [{ id: "drive-previous", driveId: "previous" }];
    await saveReceiptChanges(row, { ...scope, added: [photo, pdf], removed });
    vi.mocked(uploadReceipt).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new TypeError());
    await syncReceipts(target);
    expect(updateReceiptLinks).not.toHaveBeenCalled();
    const displayed = mergeReceipts(["previous"], await local());
    expect(displayed.map((item) => item.name)).toEqual(["meal.jpg", "bill.pdf"]);
    await syncReceipts(target);
    expect(updateReceiptLinks).toHaveBeenCalledWith("token", "sheet", "expense",
      ["file-1", "file-2"], ["previous"], expect.any(Function));
    await saveReceiptChanges(row, { ...scope, added: [], removed: displayed });
    vi.mocked(updateReceiptLinks).mockRejectedValueOnce(new TypeError());
    await syncReceipts(target);
    expect(mergeReceipts(["file-1", "file-2"], await local())).toEqual([]);
    expect((await local()).every((item) => item.removed && item.status === "error")).toBe(true);
    await syncReceipts(target);
    expect(await local()).toEqual([]);
    expect((await db.transactions.get(row.id))?.receiptDriveIds).toEqual([]);
    expect(uploadReceipt).toHaveBeenCalledTimes(3);
  });
});
