import { useMutation, useQueryClient } from "@tanstack/react-query";
import { liveQuery } from "dexie";
import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { db } from "../../../lib/db";
import { toast } from "sonner";
import { refreshTransactionHistoryInBackground } from "../../../components/TransactionFlow/refreshTransactionHistory";
import { IS_DEV_MODE } from "../../../lib/mock";
import type { ReceiptScope } from "../../../lib/receipts";
import { syncReceipts } from "../../../lib/receiptSync";

export const ReceiptContext = createContext<(ReceiptScope & {
  token: string | null;
  retry: () => void;
  localIds: ReadonlySet<string>;
}) | null>(null);

export function useReceiptSync(
  userId: string | null, sheetId: string | null, token: string | null, online: boolean,
) {
  const client = useQueryClient();
  const scope = useMemo(() => userId && sheetId ? {
    userId, sheetId, token: online && !IS_DEV_MODE ? token : null,
  } : null, [userId, sheetId, token, online]);
  const active = useRef(scope);
  useEffect(() => {
    active.current = scope;
    return () => { active.current = null; };
  }, [scope]);

  // History can contain thousands of ordinary transactions. Use one key-only
  // query to identify rows with offline changes before watching individual files.
  const [index, setIndex] = useState<{ userId: string; sheetId: string; ids: Set<string> }>();
  useEffect(() => {
    if (!userId || !sheetId) return;
    const subscription = liveQuery(() => db.receipts.where("[userId+sheetId+status]")
      .anyOf(["pending", "uploaded", "error", "local"].map((status) => [userId, sheetId, status]))
      .primaryKeys()).subscribe({
      next: (keys) => {
        setIndex(keys.length ? { userId, sheetId, ids: new Set(keys.map((key) => key[2])) } : undefined);
      },
      error: () => toast.error("Couldn’t load saved receipts."),
    });
    return () => subscription.unsubscribe();
  }, [userId, sheetId]);

  const { mutate } = useMutation({
    scope: { id: JSON.stringify(["receipts", userId, sheetId]) },
    networkMode: "always",
    retry: false,
    gcTime: 0,
    mutationFn: async () => {
      if (!scope?.token || active.current !== scope) return;
      const isCurrent = () => active.current === scope;
      const { linked, failed } = await syncReceipts({ ...scope, token: scope.token, isCurrent });
      if (!isCurrent()) return;
      if (linked) {
        refreshTransactionHistoryInBackground(client, sheetId, userId);
        void client.invalidateQueries({ queryKey: ["recentTransactions", sheetId, userId] });
      }
      if (failed) {
        toast.error("Receipt sync failed. Open the transaction to retry.", { id: "receipt-sync" });
      }
    },
    onError: () => {
      if (active.current === scope) toast.error("Couldn’t sync receipts. Try again.");
    },
  });
  const retry = useCallback(() => {
    if (scope?.token && active.current === scope) mutate();
  }, [scope, mutate]);
  return useMemo(() => scope && {
    ...scope,
    retry,
    localIds: index?.sheetId === scope.sheetId && index.userId === scope.userId
      ? index.ids : new Set<string>(),
  }, [scope, retry, index]);
}
