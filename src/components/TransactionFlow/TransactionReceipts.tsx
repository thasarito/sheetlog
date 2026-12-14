import { useQueries } from "@tanstack/react-query";
import { liveQuery } from "dexie";
import { AlertCircle, Clock } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { db } from "../../lib/db";
import { readReceiptMetadata } from "../../lib/receiptDrive";
import { isTransactionInSheetScope } from "../../lib/transactionScope";
import { ReceiptContext } from "../../app/providers/transactions/ReceiptContext";
import {
  mergeReceipts,
  type ReceiptChanges,
  type ReceiptItem,
  type StoredReceipt,
  transactionReceipts,
} from "../../lib/receipts";
import type { TransactionRecord } from "../../lib/types";
import { ReceiptPicker, type RenderReceiptActions } from "./ReceiptPicker";
import { ReceiptPreview } from "./ReceiptPreview";

function useReceipts(transaction?: TransactionRecord, editing = false) {
  const context = useContext(ReceiptContext);
  const userId = context?.userId;
  const sheetId = context?.sheetId;
  const id = transaction?.id;
  const key = JSON.stringify([userId, sheetId, id]);
  const [snapshot, setSnapshot] = useState<{
    key: string;
    rows: StoredReceipt[];
    linked?: string[];
    error?: string;
  }>();
  useEffect(() => {
    if (!userId || !sheetId || !id) return;
    const subscription = liveQuery(async () => {
      const rows = await transactionReceipts({ userId, sheetId }, id).toArray();
      // A retry may finish while the editor still holds the initial history row.
      const latest = editing ? await db.transactions.get(id) : undefined;
      const linked = latest && isTransactionInSheetScope(latest, sheetId, userId)
        ? latest.receiptDriveIds : undefined;
      return { key, rows, linked };
    }).subscribe({
      next: setSnapshot,
      error: () => setSnapshot({ key, rows: [], error: "Couldn’t load local receipts." }),
    });
    return () => subscription.unsubscribe();
  }, [userId, sheetId, id, key, editing]);

  const current = snapshot?.key === key ? snapshot : undefined;
  const rows = current?.rows ?? [];
  return {
    context,
    key,
    items: mergeReceipts(current?.linked ?? transaction?.receiptDriveIds ?? [], rows),
    loading: Boolean(id && !current),
    error: current?.error ?? rows.find((row) => row.error)?.error,
    pendingRemoval: rows.some((row) => row.removed),
  };
}

export function ReceiptEditor({
  transaction, draft, onChange, disabled, renderActions,
}: {
  transaction?: TransactionRecord;
  draft?: ReceiptChanges;
  onChange: (draft?: ReceiptChanges) => void;
  disabled: boolean;
  renderActions?: RenderReceiptActions;
}) {
  const { context, items, key, loading, error } = useReceipts(transaction, true);
  const remote = items.filter((item) => !item.mimeType && item.driveId);
  const metadata = useQueries({
    queries: remote.map(({ driveId }) => ({
      queryKey: ["receipts", "type", context?.userId, context?.sheetId, driveId],
      enabled: Boolean(context?.token && driveId && !loading),
      queryFn: ({ signal }: { signal: AbortSignal }) => {
        if (!context?.token || !driveId) throw new Error("Receipt is offline.");
        return readReceiptMetadata(context.token, driveId, signal);
      },
      staleTime: Infinity,
      retry: false,
    })),
  });
  if (!context) return null;
  const { sheetId, userId } = context;
  const changes = draft?.sheetId === sheetId && draft.userId === userId ? draft : undefined;
  const value = [
    ...items.filter((item) => !changes?.removed.some((old) => old.id === item.id)).map((item) => {
      const mimeType = item.mimeType || metadata[remote.indexOf(item)]?.data?.mimeType;
      return mimeType && !item.mimeType ? { ...item, mimeType } : item;
    }),
    ...(changes?.added ?? []).filter((item) => !items.some((old) => old.id === item.id)),
  ];

  const change = (next: ReceiptItem[]) => {
    const added = next.filter((item) => !items.some((old) => old.id === item.id));
    const removed = items.filter((item) => !next.some((current) => current.id === item.id))
      .map(({ id, driveId }) => ({ id, driveId }));
    onChange(added.length || removed.length ? { userId, sheetId, added, removed } : undefined);
  };
  return (
    <ReceiptPicker key={key} value={value} onChange={change} renderActions={renderActions}
        disabled={disabled || loading} syncError={error} onRetry={context.token ? context.retry : undefined} />
  );
}

export function ReceiptThumbnail({ transaction }: { transaction: TransactionRecord }) {
  const { context, items, error, pendingRemoval } = useReceipts(transaction);
  if (!context || (!items.length && !error && !pendingRemoval)) return null;
  return (
    <span data-testid="receipt-thumbnail" className="relative mr-2 grid size-8 shrink-0 place-items-center rounded-lg bg-muted">
      {items.length > 0 ? (
        <span className="size-full overflow-hidden rounded-lg"><ReceiptPreview item={items[0]} history /></span>
      ) : <Clock className="size-4 text-muted-foreground" />}
      {error ? (
        <AlertCircle className="absolute -right-1 -top-1 size-4 rounded-full bg-background text-destructive" />
      ) : items.length > 1 ? (
        <span className="absolute -right-1 -top-1 rounded-full bg-foreground px-1 text-[10px] text-background">
          {items.length}
        </span>
      ) : null}
    </span>
  );
}
