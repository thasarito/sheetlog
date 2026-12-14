import type React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { refreshTransactionHistoryInBackground } from "../../../components/TransactionFlow/refreshTransactionHistory";
import { transactionQueryKeys } from "../../../components/TransactionFlow/transactionQueryKeys";
import { ReceiptContext, useReceiptSync } from "./ReceiptContext";
import {
  clearTransactionReceipts,
  deleteLocalTransaction,
  type ReceiptChanges,
  ReceiptStorageError,
  saveReceiptChanges,
} from "../../../lib/receipts";
import { db } from "../../../lib/db";
import {
  deleteRow as realDeleteRow,
  DuplicateTransactionIdError,
  ensurePlaceHeaders as realEnsurePlaceHeaders,
  getSheetTabId as realGetSheetTabId,
  readLinkedReimbursements as realReadLinkedReimbursements,
  readTransactionById as realReadTransactionById,
  readTransactionIdMap as realReadTransactionIdMap,
  updateRow as realUpdateRow,
} from "../../../lib/google";
import { mapGoogleSyncError } from "../../../lib/googleErrors";
import {
  IS_DEV_MODE,
  deleteRow as mockDeleteRow,
  ensurePlaceHeaders as mockEnsurePlaceHeaders,
  getSheetTabId as mockGetSheetTabId,
  readLinkedReimbursements as mockReadLinkedReimbursements,
  readTransactionById as mockReadTransactionById,
  readTransactionIdMap as mockReadTransactionIdMap,
  updateRow as mockUpdateRow,
} from "../../../lib/mock";
import {
  calculateReimbursementSummary,
  isReimbursableExpense,
  validateReimbursementAmount,
} from "../../../lib/reimbursements";
import { getRecentCategories, updateRecentCategory } from "../../../lib/settings";
import {
  SheetMutationLockLostError,
  withSheetMutationLock,
} from "../../../lib/sheetMutationLock";
import { syncPendingTransactions } from "../../../lib/sync";
import { toLocalTransactionRecord } from "../../../lib/transactionHistory";
import {
  InvalidTransactionPlaceError,
  applyTransactionUpdate,
  composePlaceUpdateIntent,
  normalizeTransactionInput,
  sameTransactionPlace,
} from "../../../lib/transactionPlace";
import {
  LEGACY_TRANSACTION_SCOPE_ERROR,
  getTransactionTargetSheetId,
  getTransactionTargetUserId,
  isTransactionInSheetScope,
} from "../../../lib/transactionScope";
import type {
  RecentCategories,
  TransactionInput,
  TransactionRecord,
  TransactionType,
  TransactionUpdateInput,
} from "../../../lib/types";
import { useConnectivity } from "../connectivity/ConnectivityContext";
import { useSession } from "../session/session.hooks";
import { useWorkspace } from "../workspace/workspace.hooks";
import {
  TransactionsContext,
  type TransactionsContextValue,
  type UndoResult,
} from "./TransactionsContext";

const deleteRow = IS_DEV_MODE ? mockDeleteRow : realDeleteRow;
const ensurePlaceHeaders = IS_DEV_MODE
  ? mockEnsurePlaceHeaders
  : realEnsurePlaceHeaders;
const getSheetTabId = IS_DEV_MODE ? mockGetSheetTabId : realGetSheetTabId;
const readLinkedReimbursements = IS_DEV_MODE
  ? mockReadLinkedReimbursements
  : realReadLinkedReimbursements;
const readTransactionById = IS_DEV_MODE
  ? mockReadTransactionById
  : realReadTransactionById;
const readTransactionIdMap = IS_DEV_MODE ? mockReadTransactionIdMap : realReadTransactionIdMap;
const updateRow = IS_DEV_MODE ? mockUpdateRow : realUpdateRow;

class ReimbursementValidationError extends Error {}

class TransactionScopeError extends Error {}

class RemoteTransactionMissingError extends Error {}

class RemoteTransactionRollbackError extends Error {
  constructor(cause: unknown) {
    super("Could not restore the Sheet row after a concurrent local change", {
      cause,
    });
    this.name = "RemoteTransactionRollbackError";
  }
}

const LINKED_CURRENCY_MISMATCH =
  "Linked reimbursement currency mismatch";

function requireTransactionScope(
  transaction: TransactionRecord,
  sheetId: string | null,
  userId: string | null,
): void {
  if (!sheetId) {
    throw new TransactionScopeError("No active Sheet workspace");
  }
  if (!userId) {
    throw new TransactionScopeError("Google account identity is unavailable");
  }

  const targetSheetId = getTransactionTargetSheetId(transaction);
  const targetUserId = getTransactionTargetUserId(transaction);
  if (!targetSheetId || !targetUserId) {
    throw new TransactionScopeError(LEGACY_TRANSACTION_SCOPE_ERROR);
  }
  if (targetSheetId !== sheetId) {
    throw new TransactionScopeError(
      "Transaction belongs to a different Sheet workspace",
    );
  }
  if (targetUserId !== userId) {
    throw new TransactionScopeError(
      "Transaction belongs to a different Google account",
    );
  }
}

function canDeleteAsLegacyRecovery(
  transaction: TransactionRecord,
  sheetId: string | null,
): boolean {
  const targetSheetId = getTransactionTargetSheetId(transaction);
  return (
    !getTransactionTargetUserId(transaction) &&
    (!targetSheetId || targetSheetId === sheetId)
  );
}

function lockLinkedInput(
  input: TransactionUpdateInput,
  original: TransactionRecord,
): TransactionUpdateInput {
  return {
    ...input,
    type: original.type,
    category: original.category,
    currency: original.currency,
    for: original.for,
    reimbursesTransactionId: original.reimbursesTransactionId,
  };
}

function isSameProviderRevision(
  current: TransactionRecord,
  expected: TransactionRecord,
): boolean {
  return (
    current.id === expected.id &&
    current.status === expected.status &&
    current.deleteIntent === expected.deleteIntent &&
    current.createdAt === expected.createdAt &&
    current.updatedAt === expected.updatedAt &&
    current.targetSheetId === expected.targetSheetId &&
    current.targetUserId === expected.targetUserId &&
    current.sheetId === expected.sheetId &&
    current.sheetRow === expected.sheetRow &&
    current.sheetRowValid === expected.sheetRowValid &&
    current.error === expected.error &&
    current.placeUpdateIntent === expected.placeUpdateIntent &&
    current.type === expected.type &&
    current.amount === expected.amount &&
    current.currency === expected.currency &&
    current.account === expected.account &&
    current.for === expected.for &&
    current.category === expected.category &&
    current.date === expected.date &&
    (current.note ?? "") === (expected.note ?? "") &&
    (current.reimbursesTransactionId ?? "") ===
      (expected.reimbursesTransactionId ?? "") &&
    sameTransactionPlace(current.place, expected.place)
  );
}

const DEFAULT_RECENTS: RecentCategories = {
  expense: [],
  income: [],
  transfer: [],
};

type TransactionsState = {
  queueCount: number;
  recentCategories: RecentCategories;
  isSyncing: boolean;
  lastSyncError: string | null;
  lastSyncErrorAt: string | null;
  lastSyncErrorScope: ActiveTransactionScope | null;
  lastSyncAt: string | null;
};

type ActiveTransactionScope = {
  accessToken: string | null;
  sheetId: string | null;
  userId: string | null;
};

function isSameActiveScope(
  left: ActiveTransactionScope,
  right: ActiveTransactionScope,
): boolean {
  return (
    left.accessToken === right.accessToken &&
    left.sheetId === right.sheetId &&
    left.userId === right.userId
  );
}

type TransactionsAction =
  | {
      type: "set_stats";
      queueCount: number;
    }
  | { type: "set_recent"; recentCategories: RecentCategories }
  | { type: "sync_start" }
  | { type: "sync_end" }
  | {
      type: "sync_error";
      message: string;
      at: string;
      scope: ActiveTransactionScope;
    }
  | { type: "clear_stale_sync_error"; activeScope: ActiveTransactionScope }
  | { type: "sync_success"; at: string };

function transactionsReducer(
  state: TransactionsState,
  action: TransactionsAction
): TransactionsState {
  switch (action.type) {
    case "set_stats":
      return {
        ...state,
        queueCount: action.queueCount,
      };
    case "set_recent":
      return { ...state, recentCategories: action.recentCategories };
    case "sync_start":
      return { ...state, isSyncing: true };
    case "sync_end":
      return { ...state, isSyncing: false };
    case "sync_error":
      return {
        ...state,
        lastSyncError: action.message,
        lastSyncErrorAt: action.at,
        lastSyncErrorScope: action.scope,
      };
    case "clear_stale_sync_error":
      if (
        !state.lastSyncErrorScope ||
        isSameActiveScope(state.lastSyncErrorScope, action.activeScope)
      ) {
        return state;
      }
      return {
        ...state,
        lastSyncError: null,
        lastSyncErrorAt: null,
        lastSyncErrorScope: null,
      };
    case "sync_success":
      return {
        ...state,
        lastSyncError: null,
        lastSyncErrorAt: null,
        lastSyncErrorScope: null,
        lastSyncAt: action.at,
      };
    default:
      return state;
  }
}

export function TransactionsProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const { accessToken, userProfile, signOut } = useSession();
  const { sheetId, sheetTabId } = useWorkspace();
  const userId = userProfile?.id ?? null;
  const { isOnline } = useConnectivity();
  const receiptContext = useReceiptSync(userId, sheetId, accessToken, isOnline);
  const syncReceipts = receiptContext?.retry;
  const [state, dispatch] = useReducer(transactionsReducer, {
    queueCount: 0,
    recentCategories: DEFAULT_RECENTS,
    isSyncing: false,
    lastSyncError: null,
    lastSyncErrorAt: null,
    lastSyncErrorScope: null,
    lastSyncAt: null,
  });
  const syncingRef = useRef(state.isSyncing);
  const operationTailRef = useRef<Promise<void>>(Promise.resolve());
  const activeScopeRef = useRef<ActiveTransactionScope>({
    accessToken,
    sheetId,
    userId,
  });
  activeScopeRef.current = { accessToken, sheetId, userId };

  useEffect(() => {
    syncingRef.current = state.isSyncing;
  }, [state.isSyncing]);

  useEffect(() => {
    dispatch({
      type: "clear_stale_sync_error",
      activeScope: { accessToken, sheetId, userId },
    });
  }, [accessToken, sheetId, userId]);

  const refreshStats = useCallback(async () => {
    const requestedScope = { accessToken, sheetId, userId };
    if (!sheetId || !userId) {
      if (isSameActiveScope(activeScopeRef.current, requestedScope)) {
        dispatch({ type: "set_stats", queueCount: 0 });
      }
      return;
    }
    const pendingRows = await db.transactions
      .where("status")
      .equals("pending")
      .toArray();
    if (isSameActiveScope(activeScopeRef.current, requestedScope)) {
      dispatch({
        type: "set_stats",
        queueCount: pendingRows.filter((row) =>
          isTransactionInSheetScope(row, sheetId, userId),
        ).length,
      });
    }
  }, [accessToken, sheetId, userId]);

  const invalidateTransactions = useCallback(
    async (refreshRemoteHistory = false) => {
      const invalidations = [
        queryClient.invalidateQueries({ queryKey: transactionQueryKeys.local }),
        queryClient.invalidateQueries({ queryKey: ["recentTransactions"] }),
        queryClient.invalidateQueries({
          queryKey: transactionQueryKeys.history,
          refetchType: "none",
        }),
        queryClient.invalidateQueries({
          queryKey: transactionQueryKeys.reimbursements,
        }),
        queryClient.invalidateQueries({ queryKey: ["transactionById"] }),
      ];
      if (refreshRemoteHistory) {
        refreshTransactionHistoryInBackground(queryClient, sheetId, userId);
      }
      await Promise.all(invalidations);
    },
    [queryClient, sheetId, userId],
  );

  const refreshMutationState = useCallback(
    async (refreshRemoteHistory = false) => {
      await Promise.allSettled([
        invalidateTransactions(refreshRemoteHistory),
        refreshStats(),
      ]);
    },
    [invalidateTransactions, refreshStats],
  );

  const runExclusive = useCallback(
    <Result,>(operation: () => Promise<Result>): Promise<Result> => {
      const result = operationTailRef.current.then(operation, operation);
      operationTailRef.current = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    async function loadRecents() {
      const stored = await getRecentCategories();
      if (!cancelled) {
        dispatch({ type: "set_recent", recentCategories: stored });
      }
    }
    void loadRecents();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    void refreshStats();
  }, [refreshStats]);

  const performSync = useCallback(async () => {
    if (!accessToken || !sheetId || !userId) {
      return;
    }
    const requestedScope = { accessToken, sheetId, userId };
    const requestIsCurrent = () =>
      isSameActiveScope(activeScopeRef.current, requestedScope);
    let refreshRemoteHistory = false;
    syncingRef.current = true;
    dispatch({ type: "sync_start" });
    try {
      const syncedCount = await syncPendingTransactions(
        accessToken,
        sheetId,
        userId,
      );
      refreshRemoteHistory = syncedCount > 0;
      if (requestIsCurrent()) {
        dispatch({ type: "sync_success", at: new Date().toISOString() });
      }
    } catch (error) {
      refreshRemoteHistory = true;
      const info = mapGoogleSyncError(error);
      if (info.shouldClearAuth) {
        signOut(accessToken);
      }
      if (requestIsCurrent()) {
        dispatch({
          type: "sync_error",
          message: info.message,
          at: new Date().toISOString(),
          scope: requestedScope,
        });
      }
    } finally {
      if (requestIsCurrent()) syncReceipts?.();
      try {
        await refreshStats();
      } finally {
        try {
          await invalidateTransactions(refreshRemoteHistory);
        } finally {
          dispatch({ type: "sync_end" });
          syncingRef.current = false;
        }
      }
    }
  }, [accessToken, sheetId, userId, refreshStats, invalidateTransactions, signOut, syncReceipts]);

  const syncNow = useCallback(
    () => runExclusive(performSync),
    [performSync, runExclusive],
  );

  useEffect(() => {
    if (isOnline && accessToken && sheetId && userId) {
      void syncNow();
    }
  }, [isOnline, accessToken, sheetId, userId, syncNow]);

  const markRecentCategory = useCallback(
    async (type: TransactionType, category: string) => {
      const updated = await updateRecentCategory(type, category);
      dispatch({ type: "set_recent", recentCategories: updated });
    },
    []
  );

  const addTransactionLocally = useCallback(
    async (input: TransactionInput, receipts?: ReceiptChanges) => {
      const normalizedInput = normalizeTransactionInput(input);
      if (!sheetId) {
        throw new TransactionScopeError("No active Sheet workspace");
      }
      if (!userId) {
        throw new TransactionScopeError(
          "Google account identity is unavailable",
        );
      }
      const now = new Date().toISOString();
      const id =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `${Date.now()}`;
      const record: TransactionRecord = {
        ...normalizedInput,
        id,
        status: "pending",
        createdAt: now,
        updatedAt: now,
        targetSheetId: sheetId,
        targetUserId: userId,
      };
      if (receipts) {
        await db.transaction("rw", db.transactions, db.receipts, async () => {
          await db.transactions.add(record);
          await saveReceiptChanges(record, receipts);
        }).catch((cause) => { throw new ReceiptStorageError(cause); });
      } else {
        await db.transactions.add(record);
      }
      await Promise.allSettled([
        refreshMutationState(),
        markRecentCategory(normalizedInput.type, normalizedInput.category),
      ]);
      return (await db.transactions.get(id)) ?? record;
    },
    [markRecentCategory, refreshMutationState, sheetId, userId]
  );

  const queueTransactionUpdate = useCallback(
    async (
      id: string,
      input: TransactionUpdateInput,
      now: string,
      expectedRevision?: TransactionRecord,
      authoritativeBase?: TransactionRecord,
      receipts?: ReceiptChanges,
    ) =>
      db.transaction("rw", db.transactions, db.receipts, async () => {
        const transaction = await db.transactions.get(id);
        if (!transaction) {
          return { kind: "missing" as const };
        }
        requireTransactionScope(transaction, sheetId, userId);
        if (
          expectedRevision &&
          !isSameProviderRevision(transaction, expectedRevision)
        ) {
          return { kind: "superseded" as const, record: transaction };
        }
        if (transaction.deleteIntent) {
          throw new ReimbursementValidationError(
            "Reimbursement removal is pending; retry undo instead",
          );
        }

        const baseTransaction: TransactionRecord = authoritativeBase
          ? {
              ...transaction,
              ...authoritativeBase,
              id: transaction.id,
              status: transaction.status,
              targetSheetId: transaction.targetSheetId,
              targetUserId: transaction.targetUserId,
            }
          : transaction;
        if (authoritativeBase && !authoritativeBase.place) {
          delete baseTransaction.place;
        }
        const safeInput = baseTransaction.reimbursesTransactionId
          ? lockLinkedInput(input, baseTransaction)
          : input;
        const targetsExistingRow =
          transaction.status === "synced" ||
          transaction.sheetId !== undefined ||
          transaction.sheetRow !== undefined ||
          transaction.placeUpdateIntent !== undefined;
        const nextPlaceIntent = targetsExistingRow
          ? composePlaceUpdateIntent(
              transaction.placeUpdateIntent,
              safeInput,
            )
          : undefined;
        const queuedRecord: TransactionRecord = {
          ...applyTransactionUpdate(baseTransaction, safeInput),
          status: "pending",
          sheetRow: undefined,
          error: undefined,
          updatedAt: now,
          ...(nextPlaceIntent
            ? { placeUpdateIntent: nextPlaceIntent }
            : {}),
        };
        if (!nextPlaceIntent) delete queuedRecord.placeUpdateIntent;
        const localRecord = toLocalTransactionRecord(queuedRecord);
        await db.transactions.put(localRecord);
        if (receipts) await saveReceiptChanges(localRecord, receipts);
        return { kind: "queued" as const, record: localRecord };
      }),
    [sheetId, userId],
  );

  const updateTransactionUnlocked = useCallback(
    async (id: string, input: TransactionUpdateInput, receipts?: ReceiptChanges) => {
      const transaction = await db.transactions.get(id);
      if (!transaction) return;
      requireTransactionScope(transaction, sheetId, userId);
      if (transaction.deleteIntent) {
        throw new ReimbursementValidationError(
          "Reimbursement removal is pending; retry undo instead",
        );
      }
      if (receipts && (receipts.sheetId !== sheetId || receipts.userId !== userId)) {
        throw new TransactionScopeError("Receipt belongs to a different workspace.");
      }
      applyTransactionUpdate(transaction, input);

      const now = new Date().toISOString();
      let attemptedRevision: TransactionRecord | undefined;
      let attemptedBase: TransactionRecord | undefined;

      // Save attachment edits atomically on device before either remote write.
      if (
        !receipts &&
        transaction.status === "synced" &&
        accessToken &&
        sheetId &&
        userId
      ) {
        try {
          const directResult = await withSheetMutationLock(
            { sheetId, userId },
            async (mutationGuard) => {
              const latestTransaction = await db.transactions.get(id);
              if (!latestTransaction) {
                return { kind: "missing" as const };
              }
              requireTransactionScope(latestTransaction, sheetId, userId);
              if (latestTransaction.status !== "synced") {
                return { kind: "defer" as const };
              }
              attemptedRevision = latestTransaction;
              const reconcileMissingRemote = async () => {
                await mutationGuard.assertOwnership();
                return db.transaction("rw", db.transactions, db.receipts, async () => {
                  const current = await db.transactions.get(
                    latestTransaction.id,
                  );
                  if (!current) return { kind: "missing" as const };
                  if (!isSameProviderRevision(current, latestTransaction)) {
                    return {
                      kind: "preserved" as const,
                      record: current,
                    };
                  }
                  await clearTransactionReceipts(current);
                  await db.transactions.delete(latestTransaction.id);
                  return { kind: "deleted" as const };
                });
              };
              const idMap = await readTransactionIdMap(accessToken, sheetId);
              const currentRow = idMap.get(latestTransaction.id);

              if (currentRow === undefined) {
                const localResult = await reconcileMissingRemote();
                if (localResult.kind === "preserved") return localResult;
                if (localResult.kind === "missing") return localResult;
                throw new RemoteTransactionMissingError(
                  "Transaction no longer exists in Google Sheets. Refresh history to continue.",
                );
              }
              const remoteChild = await readTransactionById(
                accessToken,
                sheetId,
                latestTransaction.id,
              );

              if (!remoteChild) {
                const localResult = await reconcileMissingRemote();
                if (localResult.kind === "preserved") return localResult;
                if (localResult.kind === "missing") return localResult;
                throw new RemoteTransactionMissingError(
                  "Transaction no longer exists in Google Sheets. Refresh history to continue.",
                );
              }

              const safeInput = remoteChild.reimbursesTransactionId
                ? lockLinkedInput(input, remoteChild)
                : { ...input, reimbursesTransactionId: undefined };
              const rowToUpdate = remoteChild.sheetRow ?? currentRow;
              const directPlaceIntent = composePlaceUpdateIntent(
                undefined,
                safeInput,
              );
              const remoteAuthoritativeBase: TransactionRecord = {
                ...latestTransaction,
                ...remoteChild,
                id: latestTransaction.id,
                status: "synced",
                sheetId,
                sheetRow: rowToUpdate,
              };
              if (!remoteChild.place) delete remoteAuthoritativeBase.place;
              if (!remoteChild.receiptDriveIds) delete remoteAuthoritativeBase.receiptDriveIds;
              attemptedBase = remoteAuthoritativeBase;
              const updatedRecord: TransactionRecord = {
                ...applyTransactionUpdate(
                  remoteAuthoritativeBase,
                  safeInput,
                ),
                updatedAt: now,
                error: undefined,
              };
              delete updatedRecord.placeUpdateIntent;

              if (
                remoteChild.reimbursesTransactionId &&
                updatedRecord.amount !== remoteChild.amount
              ) {
                const sourceId = remoteChild.reimbursesTransactionId;
                const source = sourceId
                  ? await readTransactionById(accessToken, sheetId, sourceId)
                  : null;

                if (!source) {
                  throw new ReimbursementValidationError(
                    "Original expense unavailable",
                  );
                }
                if (!isReimbursableExpense(source)) {
                  throw new ReimbursementValidationError(
                    "Original expense is no longer reimbursable",
                  );
                }
                if (source.currency !== remoteChild.currency) {
                  throw new ReimbursementValidationError(
                    "Reimbursement currency no longer matches original expense",
                  );
                }

                const [remoteRows, localRows] = await Promise.all([
                  readLinkedReimbursements(accessToken, sheetId, source.id),
                  db.transactions.toArray().then((rows) =>
                    rows.filter((row) =>
                      isTransactionInSheetScope(row, sheetId, userId),
                    ),
                  ),
                ]);
                const summary = calculateReimbursementSummary(
                  source,
                  remoteRows,
                  localRows,
                  remoteChild.id,
                );
                if (summary.currencyMismatchIds.length > 0) {
                  throw new ReimbursementValidationError(
                    LINKED_CURRENCY_MISMATCH,
                  );
                }
                const amountError = validateReimbursementAmount(
                  updatedRecord.amount,
                  summary,
                );
                if (amountError) {
                  throw new ReimbursementValidationError(amountError);
                }
              }

              if (
                directPlaceIntent === "set" ||
                directPlaceIntent === "clear"
              ) {
                await mutationGuard.assertOwnership();
                await ensurePlaceHeaders(accessToken, sheetId);
              }
              await mutationGuard.assertOwnership();
              await updateRow(
                accessToken,
                sheetId,
                rowToUpdate,
                updatedRecord,
              );
              await mutationGuard.assertOwnership();
              const localCommit = await db.transaction(
                "rw",
                db.transactions,
                async () => {
                  const current = await db.transactions.get(id);
                  if (
                    !current ||
                    !isTransactionInSheetScope(current, sheetId, userId)
                  ) {
                    return { kind: "rollback" as const };
                  }
                  if (!isSameProviderRevision(current, latestTransaction)) {
                    return {
                      kind: "preserved" as const,
                      record: current,
                    };
                  }
                  const syncedRecord = toLocalTransactionRecord({
                    ...updatedRecord,
                    status: "synced",
                    sheetId,
                    targetSheetId: sheetId,
                    targetUserId: userId,
                    sheetRow: rowToUpdate,
                    error: undefined,
                  });
                  delete syncedRecord.placeUpdateIntent;
                  await db.transactions.put(syncedRecord);
                  return {
                    kind: "synced" as const,
                    record: syncedRecord,
                  };
                },
              );

              if (localCommit.kind === "rollback") {
                try {
                  const freshIdMap = await readTransactionIdMap(
                    accessToken,
                    sheetId,
                  );
                  const rollbackRow = freshIdMap.get(latestTransaction.id);
                  if (rollbackRow !== undefined) {
                    await mutationGuard.assertOwnership();
                    await updateRow(
                      accessToken,
                      sheetId,
                      rollbackRow,
                      remoteChild,
                    );
                  }
                } catch (rollbackError) {
                  if (rollbackError instanceof SheetMutationLockLostError) {
                    throw rollbackError;
                  }
                  throw new RemoteTransactionRollbackError(rollbackError);
                }
                return { kind: "missing" as const };
              }
              return localCommit;
            },
          );
          if (directResult.kind === "missing") {
            return undefined;
          }
          if (
            directResult.kind === "synced" ||
            directResult.kind === "preserved"
          ) {
            await refreshMutationState(true);
            if (input.type || input.category) {
              await Promise.allSettled([
                markRecentCategory(
                  directResult.record.type,
                  directResult.record.category,
                ),
              ]);
            }
            if (
              directResult.kind === "preserved" &&
              (directResult.record.status === "pending" ||
                directResult.record.status === "error" ||
                directResult.record.deleteIntent) &&
              isOnline
            ) {
              await performSync().catch(() => undefined);
              return await db.transactions.get(id);
            }
            return directResult.record;
          }
        } catch (error) {
          if (
            error instanceof InvalidTransactionPlaceError ||
            error instanceof ReimbursementValidationError ||
            error instanceof RemoteTransactionMissingError ||
            error instanceof RemoteTransactionRollbackError ||
            error instanceof DuplicateTransactionIdError ||
            error instanceof SheetMutationLockLostError
          ) {
            throw error;
          }
          console.warn(
            "In-place update failed, falling back to pending:",
            error
          );
          const queued = await queueTransactionUpdate(
            id,
            input,
            now,
            attemptedRevision,
            attemptedBase,
          );
          await refreshMutationState();
          if (
            queued.kind !== "missing" &&
            (input.type || input.category)
          ) {
            await Promise.allSettled([
              markRecentCategory(
                queued.record.type,
                queued.record.category,
              ),
            ]);
          }
          if (
            queued.kind !== "missing" &&
            isOnline &&
            accessToken &&
            sheetId
          ) {
            await performSync().catch(() => undefined);
          }
          return await db.transactions.get(id);
        }
      }

      try {
        await queueTransactionUpdate(id, input, now, undefined, undefined, receipts);
      } catch (cause) {
        if (receipts) throw new ReceiptStorageError(cause);
        throw cause;
      }
      await refreshMutationState();
      if (input.type || input.category) {
        const pendingRecord = await db.transactions.get(id);
        if (pendingRecord) {
          await Promise.allSettled([
            markRecentCategory(
              pendingRecord.type,
              pendingRecord.category,
            ),
          ]);
        }
      }
      if (isOnline && accessToken && sheetId) {
        await performSync().catch(() => undefined);
      }
      return await db.transactions.get(id);
    },
    [
      accessToken,
      isOnline,
      sheetId,
      userId,
      markRecentCategory,
      performSync,
      queueTransactionUpdate,
      refreshMutationState,
    ]
  );

  const undoLastUnlocked = useCallback(async (): Promise<UndoResult> => {
    const requestedScope = { accessToken, sheetId, userId };
    const last = await db.transactions
      .orderBy("createdAt")
      .reverse()
      .filter((transaction) =>
        isTransactionInSheetScope(transaction, sheetId, userId),
      )
      .first();
    if (!last) {
      return { ok: false, outcome: "error", message: "Nothing to undo" };
    }

    if (last.status === "pending" || last.status === "error") {
      await deleteLocalTransaction(last);
      await refreshMutationState();
      return {
        ok: true,
        outcome: "deleted",
        message:
          last.status === "error"
            ? "Removed failed entry"
            : "Removed pending entry",
      };
    }

    let directDeleteMessage: string | null = null;
    let directDeleteCommitted = false;
    if (last.status === "synced" && accessToken && sheetId && userId) {
      try {
        directDeleteMessage = await withSheetMutationLock(
          { sheetId, userId },
          async (mutationGuard) => {
            const effectiveTabId =
              sheetTabId ?? (await getSheetTabId(accessToken, sheetId));
            if (effectiveTabId === null) {
              return null;
            }
            const idMap = await readTransactionIdMap(accessToken, sheetId);
            const currentRow = idMap.get(last.id);
            const message =
              currentRow === undefined
                ? "Removed entry already absent from Sheets"
                : "Removed last synced entry";
            if (currentRow !== undefined) {
              await mutationGuard.assertOwnership();
              await deleteRow(
                accessToken,
                sheetId,
                effectiveTabId,
                currentRow,
              );
            }
            directDeleteCommitted = true;
            await mutationGuard.assertOwnership();
            await deleteLocalTransaction(last);
            return message;
          },
        );
      } catch (error) {
        if (directDeleteCommitted) {
          throw error;
        }
        if (
          error instanceof DuplicateTransactionIdError ||
          error instanceof SheetMutationLockLostError
        ) {
          throw error;
        }
        const info = mapGoogleSyncError(error);
        if (info.shouldClearAuth) {
          signOut(accessToken);
        }
        if (isSameActiveScope(activeScopeRef.current, requestedScope)) {
          dispatch({
            type: "sync_error",
            message: info.message,
            at: new Date().toISOString(),
            scope: requestedScope,
          });
        }
      }
    }

    if (directDeleteMessage) {
      await refreshMutationState(true);
      return {
        ok: true,
        outcome: "deleted",
        message: directDeleteMessage,
      };
    }

    const now = new Date().toISOString();
    const id =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-undo`;
    const compensating: TransactionRecord = {
      ...last,
      id,
      amount: -last.amount,
      note: last.note ? `UNDO: ${last.note}` : "UNDO",
      status: "pending",
      createdAt: now,
      updatedAt: now,
      sheetRow: undefined,
      sheetId: undefined,
      targetSheetId: sheetId ?? undefined,
      targetUserId: userId ?? undefined,
      error: undefined,
    };
    delete compensating.placeUpdateIntent;
    delete compensating.receiptDriveIds;
    await db.transaction("rw", db.transactions, db.receipts, async () => {
      await db.transactions.add(compensating);
      await clearTransactionReceipts(last);
    });
    await refreshMutationState();
    if (isOnline && accessToken && sheetId) {
      await performSync().catch(() => undefined);
    }
    return {
      ok: true,
      outcome: "pending",
      message: "Undo queued as compensating entry",
    };
  }, [
    accessToken,
    sheetId,
    sheetTabId,
    userId,
    isOnline,
    performSync,
    refreshMutationState,
    signOut,
  ]);

  const deleteTransactionUnlocked = useCallback(
    async (id: string): Promise<UndoResult> => {
      const requestedScope = { accessToken, sheetId, userId };
      const transaction = await db.transactions.get(id);
      if (!transaction) {
        return {
          ok: false,
          outcome: "error",
          message: "Transaction not found",
        };
      }

      const isLegacyRecovery = canDeleteAsLegacyRecovery(
        transaction,
        sheetId,
      );
      if (!isLegacyRecovery) {
        requireTransactionScope(transaction, sheetId, userId);
      }

      const isLinkedDelete = Boolean(
        transaction.reimbursesTransactionId || transaction.deleteIntent,
      );
      if (
        !isLinkedDelete &&
        (transaction.status === "pending" || transaction.status === "error")
      ) {
        await deleteLocalTransaction(transaction);
        await refreshMutationState();
        return {
          ok: true,
          outcome: "deleted",
          message:
            transaction.status === "error"
              ? "Removed failed entry"
              : "Removed pending entry",
        };
      }

      let directDeleteMessage: string | null = null;
      let directDeleteCommitted = false;
      if (
        transaction.status === "synced" &&
        accessToken &&
        sheetId &&
        userId
      ) {
        try {
          directDeleteMessage = await withSheetMutationLock(
            { sheetId, userId },
            async (mutationGuard) => {
              const effectiveTabId =
                sheetTabId ?? (await getSheetTabId(accessToken, sheetId));
              if (effectiveTabId === null) {
                return null;
              }
              const idMap = await readTransactionIdMap(accessToken, sheetId);
              const currentRow = idMap.get(id);
              const message =
                currentRow === undefined
                  ? "Removed entry already absent from Sheets"
                  : "Removed synced entry";
              if (currentRow !== undefined) {
                await mutationGuard.assertOwnership();
                await deleteRow(
                  accessToken,
                  sheetId,
                  effectiveTabId,
                  currentRow,
                );
              }
              directDeleteCommitted = true;
              await mutationGuard.assertOwnership();
              await deleteLocalTransaction(transaction);
              return message;
            },
          );
        } catch (error) {
          if (directDeleteCommitted) {
            throw error;
          }
          if (
            error instanceof DuplicateTransactionIdError ||
            error instanceof SheetMutationLockLostError
          ) {
            throw error;
          }
          const info = mapGoogleSyncError(error);
          if (info.shouldClearAuth) {
            signOut(accessToken);
          }
          if (isSameActiveScope(activeScopeRef.current, requestedScope)) {
            dispatch({
              type: "sync_error",
              message: info.message,
              at: new Date().toISOString(),
              scope: requestedScope,
            });
          }
        }
      }

      if (directDeleteMessage) {
        await refreshMutationState(true);
        return {
          ok: true,
          outcome: "deleted",
          message: directDeleteMessage,
        };
      }

      if (isLinkedDelete) {
        const latest = await db.transactions.get(id);
        if (!latest) {
          return {
            ok: true,
            outcome: "deleted",
            message: "Reimbursement removed",
          };
        }
        if (!canDeleteAsLegacyRecovery(latest, sheetId)) {
          requireTransactionScope(latest, sheetId, userId);
        }
        await db.transactions.put({
          ...latest,
          reimbursesTransactionId:
            latest.reimbursesTransactionId ??
            transaction.reimbursesTransactionId,
          deleteIntent: true,
          status: "pending",
          updatedAt: new Date().toISOString(),
          sheetRow: undefined,
          targetSheetId: latest.targetSheetId ?? sheetId ?? undefined,
          targetUserId: latest.targetUserId ?? userId ?? undefined,
          error: undefined,
        });
        await refreshMutationState();
        if (isOnline && accessToken && sheetId) {
          await performSync().catch(() => undefined);
        }

        const remaining = await db.transactions.get(id);
        if (!remaining) {
          return {
            ok: true,
            outcome: "deleted",
            message: "Reimbursement removed",
          };
        }
        if (remaining.deleteIntent && remaining.status === "error") {
          return {
            ok: false,
            outcome: "error",
            message:
              remaining.error ||
              "Failed to remove reimbursement from Google Sheets",
          };
        }
        return {
          ok: true,
          outcome: "pending",
          message: "Reimbursement removal queued",
        };
      }

      const now = new Date().toISOString();
      const compensatingId =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `${Date.now()}-delete`;
      const compensating: TransactionRecord = {
        ...transaction,
        id: compensatingId,
        amount: -transaction.amount,
        note: transaction.note ? `DELETE: ${transaction.note}` : "DELETE",
        status: "pending",
        createdAt: now,
        updatedAt: now,
        sheetRow: undefined,
        sheetId: undefined,
        targetSheetId: sheetId ?? undefined,
        targetUserId: userId ?? undefined,
        error: undefined,
      };
      delete compensating.placeUpdateIntent;
      delete compensating.receiptDriveIds;
      await db.transactions.add(compensating);
      await refreshMutationState();
      await deleteLocalTransaction(transaction);
      await refreshMutationState();
      if (isOnline && accessToken && sheetId) {
        await performSync().catch(() => undefined);
      }
      return {
        ok: true,
        outcome: "pending",
        message: "Delete queued as compensating entry",
      };
    },
    [
      accessToken,
      sheetId,
      sheetTabId,
      userId,
      isOnline,
      performSync,
      refreshMutationState,
      signOut,
    ]
  );

  const addTransaction = useCallback(
    async (input: TransactionInput, receipts?: ReceiptChanges) => {
      const record = await addTransactionLocally(input, receipts);
      if (isOnline && accessToken && sheetId) {
        await syncNow().catch(() => undefined);
      }
      return (await db.transactions.get(record.id)) ?? record;
    },
    [accessToken, addTransactionLocally, isOnline, sheetId, syncNow],
  );

  const updateTransaction = useCallback(
    (id: string, input: TransactionUpdateInput, receipts?: ReceiptChanges) =>
      runExclusive(() => updateTransactionUnlocked(id, input, receipts)),
    [runExclusive, updateTransactionUnlocked],
  );

  const undoLast = useCallback(
    () => runExclusive(undoLastUnlocked),
    [runExclusive, undoLastUnlocked],
  );

  const deleteTransaction = useCallback(
    (id: string) => runExclusive(() => deleteTransactionUnlocked(id)),
    [deleteTransactionUnlocked, runExclusive],
  );

  const hasCurrentSyncError =
    state.lastSyncErrorScope !== null &&
    isSameActiveScope(state.lastSyncErrorScope, {
      accessToken,
      sheetId,
      userId,
    });

  const value = useMemo<TransactionsContextValue>(
    () => ({
      queueCount: state.queueCount,
      recentCategories: state.recentCategories,
      lastSyncError: hasCurrentSyncError ? state.lastSyncError : null,
      lastSyncErrorAt: hasCurrentSyncError ? state.lastSyncErrorAt : null,
      lastSyncAt: state.lastSyncAt,
      addTransaction,
      updateTransaction,
      deleteTransaction,
      undoLast,
      syncNow,
      markRecentCategory,
    }),
    [
      state.queueCount,
      state.recentCategories,
      state.lastSyncError,
      state.lastSyncErrorAt,
      state.lastSyncAt,
      hasCurrentSyncError,
      addTransaction,
      updateTransaction,
      deleteTransaction,
      undoLast,
      syncNow,
      markRecentCategory,
    ]
  );

  return (
    <TransactionsContext.Provider value={value}>
      <ReceiptContext.Provider value={receiptContext}>
        {children}
      </ReceiptContext.Provider>
    </TransactionsContext.Provider>
  );
}
