import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReceiptContext } from "../../app/providers/transactions/ReceiptContext";
import { db } from "../../lib/db";
import { downloadReceipt, readReceiptMetadata } from "../../lib/receiptDrive";
import type { StoredReceipt } from "../../lib/receipts";
import type { TransactionRecord } from "../../lib/types";
import { ReceiptEditor, ReceiptThumbnail } from "./TransactionReceipts";

vi.mock("../../lib/receiptDrive", async (original) => ({
  ...await original<typeof import("../../lib/receiptDrive")>(),
  downloadReceipt: vi.fn(),
  readReceiptMetadata: vi.fn(),
}));

const scope = {
  userId: "user", sheetId: "sheet", token: "token", localIds: new Set<string>(), retry: vi.fn(),
};
const transaction: TransactionRecord = {
  id: "tx", category: "Lunch", type: "expense", amount: 20, account: "Cash",
  currency: "THB", date: "2026-12-01", for: "Me", createdAt: "2026-12-01",
  updatedAt: "2026-12-01", status: "synced",
  targetUserId: scope.userId, targetSheetId: scope.sheetId,
};
const local: StoredReceipt = {
  id: "one", name: "receipt.jpg", driveId: "photo-id", mimeType: "image/jpeg",
  status: "error", error: "Try again", transactionId: transaction.id,
  userId: scope.userId, sheetId: scope.sheetId, thumbnail: new Blob(["mini"]),
};

function tree(client: QueryClient, children: React.ReactNode) {
  return (
    <QueryClientProvider client={client}>
      <ReceiptContext.Provider value={scope}>{children}</ReceiptContext.Provider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("URL", { createObjectURL: () => "blob:test", revokeObjectURL: vi.fn() });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await db.receipts.clear();
  await db.transactions.clear();
});

describe("transaction receipts", () => {
  it("avoids original downloads in history and recognizes a PDF on another device", async () => {
    const row = { ...transaction, receiptDriveIds: ["pdf-id"] };
    const client = new QueryClient();
    const user = userEvent.setup();
    const change = vi.fn();
    vi.mocked(readReceiptMetadata).mockResolvedValue({ mimeType: "application/pdf" });
    vi.mocked(downloadReceipt).mockResolvedValue(new Blob(["%PDF-1.4"], { type: "application/pdf" }));
    const view = render(tree(client, <ReceiptThumbnail transaction={row} />));
    expect(await screen.findByTestId("receipt-thumbnail")).toBeVisible();
    expect(readReceiptMetadata).not.toHaveBeenCalled();
    expect(downloadReceipt).not.toHaveBeenCalled();

    view.rerender(tree(client, <ReceiptEditor disabled={false} transaction={row} onChange={change} />));
    const manage = await screen.findByRole("button", { name: /Manage receipts/ });
    await waitFor(() => expect(manage).toBeEnabled());
    await user.click(manage);
    await waitFor(() => expect(readReceiptMetadata).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: /Crop/ })).toBeNull();
    expect(downloadReceipt).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "View Receipt 1" }));
    expect(await screen.findByTitle("PDF receipt")).toHaveAttribute("src", "blob:test");
    expect(screen.getByRole("link", { name: "Download PDF" })).toHaveAttribute("download", "Receipt 1.pdf");
    await user.click(screen.getByRole("button", { name: "Close receipt" }));
    await user.click(screen.getByRole("button", { name: "Remove Receipt 1" }));
    expect(change).toHaveBeenCalledWith({
      userId: "user", sheetId: "sheet", added: [], removed: [{ id: "drive-pdf-id", driveId: "pdf-id" }],
    });
    view.unmount();
    client.clear();
  });

  it("keeps a retry visible in the open editor as the receipt syncs and the full blob is evicted", async () => {
    const client = new QueryClient();
    const user = userEvent.setup();
    await db.transactions.put(transaction);
    await db.receipts.put(local);
    const view = render(tree(client,
      <ReceiptEditor transaction={transaction} onChange={vi.fn()} disabled={false} />,
    ));
    await user.click(await screen.findByRole("button", { name: /receipt sync failed/ }));
    await user.click(screen.getByRole("button", { name: "Retry receipt sync" }));
    expect(scope.retry).toHaveBeenCalledOnce();
    await act(async () => {
      await db.transaction("rw", db.transactions, db.receipts, async () => {
        await db.transactions.update(transaction.id, { receiptDriveIds: ["photo-id"] });
        await db.receipts.put({ ...local, status: "synced", error: undefined });
      });
    });
    expect(await screen.findByText("In Google Drive")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
    expect(downloadReceipt).not.toHaveBeenCalled();
    view.unmount();
    client.clear();
  });
});
