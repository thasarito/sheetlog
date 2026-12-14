import { createContext, useContext } from "react";
import type { ReceiptChanges } from "../../../lib/receipts";
import type {
  RecentCategories,
  TransactionInput,
  TransactionRecord,
  TransactionType,
  TransactionUpdateInput,
} from "../../../lib/types";

export interface UndoResult {
  ok: boolean;
  message: string;
  outcome: "deleted" | "pending" | "error";
}

export interface TransactionsContextValue {
  queueCount: number;
  recentCategories: RecentCategories;
  lastSyncError: string | null;
  lastSyncErrorAt: string | null;
  lastSyncAt: string | null;
  addTransaction: (input: TransactionInput, receipts?: ReceiptChanges) => Promise<TransactionRecord>;
  updateTransaction: (
    id: string,
    input: TransactionUpdateInput,
    receipts?: ReceiptChanges,
  ) => Promise<TransactionRecord | undefined>;
  deleteTransaction: (id: string) => Promise<UndoResult>;
  undoLast: () => Promise<UndoResult>;
  syncNow: () => Promise<void>;
  markRecentCategory: (type: TransactionType, category: string) => Promise<void>;
}

export const TransactionsContext =
  createContext<TransactionsContextValue | null>(null);

export function useTransactions() {
  const context = useContext(TransactionsContext);
  if (!context) {
    throw new Error("useTransactions must be used within TransactionsProvider");
  }
  return context;
}
