import { isCurrency } from "./currencies";
import {
  DEFAULT_ACCOUNT_COLOR,
  DEFAULT_ACCOUNT_ICON,
  DEFAULT_CATEGORY_COLORS,
  DEFAULT_CATEGORY_ICONS,
  SUGGESTED_CATEGORY_COLORS,
  SUGGESTED_CATEGORY_ICONS,
} from "./icons";
import type { ReimbursementLedgerRow } from "./reimbursements";
import {
  parseTransactionRow,
  serializeTransactionRowForUserEntered,
  TRANSACTION_HEADERS,
} from "./transactionRows";
import { QUICK_NOTE_HEADERS } from "./quickNoteSheet";
import { isReceiptDriveId, parseReceiptLinks, receiptDriveUrl, receiptLinkCell } from "./receiptLinks";
import { createCachedTransactionRecord } from "./transactionHistory";
import type {
  AccountItem,
  AnalyticsBaseCurrencySetting,
  AnalyticsBigSpendingThresholdSetting,
  CategoryConfigWithMeta,
  TransactionHistorySnapshot,
  TransactionRecord,
} from "./types";

const SHEET_NAME = "SheetLog_DB";
const TAB_NAME = "Transactions";
const RECEIPT_HEADER = "Receipts";
const RECEIPT_COLUMN = 14; // O, zero-based
const RECEIPT_COLUMN_CONFLICT =
  "Transactions column O is already in use. Receipt links were not changed.";
const ACCOUNT_TAB = "Account";
const CATEGORY_TAB = "Category";
const QUICK_NOTE_TAB = "Quick Note";
const SETTINGS_TAB = "Settings";
const ANALYTICS_BASE_CURRENCY_KEY = "analyticsBaseCurrency";
const ANALYTICS_BIG_SPENDING_THRESHOLD_KEY = "analyticsBigSpendingThreshold";
const ACCOUNT_HEADER_ROW = ["Account", "Icon", "Color"];
const CATEGORY_HEADER_ROW = ["Type", "Category", "Icon", "Color"];
const SETTINGS_HEADER_ROW = ["Key", "Value", "Updated At"];

export class GoogleApiError extends Error {
  status: number;
  code?: string;
  detail?: string;

  constructor({
    status,
    message,
    code,
    detail,
  }: {
    status: number;
    message: string;
    code?: string;
    detail?: string;
  }) {
    super(message);
    this.name = "GoogleApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export class DuplicateTransactionIdError extends Error {
  readonly transactionId: string;
  readonly firstRow: number;
  readonly duplicateRow: number;

  constructor(
    transactionId: string,
    firstRow: number,
    duplicateRow: number,
  ) {
    super(
      `Duplicate transaction ID "${transactionId}" found in ${TAB_NAME}!K at rows ${firstRow} and ${duplicateRow}. Remove the duplicate row before syncing.`,
    );
    this.name = "DuplicateTransactionIdError";
    this.transactionId = transactionId;
    this.firstRow = firstRow;
    this.duplicateRow = duplicateRow;
  }
}

export class TransactionHistoryChangedError extends Error {
  constructor() {
    super(
      "Transactions changed while history was downloading. Retry the refresh.",
    );
    this.name = "TransactionHistoryChangedError";
  }
}

export function isUnauthorizedError(error: unknown): boolean {
  return error instanceof GoogleApiError && error.status === 401;
}

const SIMPLE_A1_SHEET_TITLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function encodeA1Range(sheetTitle: string, gridRange: string): string {
  const escapedTitle = sheetTitle.replaceAll("'", "''");
  const a1Title = SIMPLE_A1_SHEET_TITLE.test(sheetTitle)
    ? escapedTitle
    : `'${escapedTitle}'`;
  return encodeURIComponent(`${a1Title}!${gridRange}`);
}

// Google Identity Services (GIS) client code removed in favor of @react-oauth/google

function parseGoogleErrorBody(body: string): {
  message?: string;
  code?: string;
  detail?: string;
} {
  const trimmed = body.trim();
  if (!trimmed) {
    return {};
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: string; status?: string };
    };
    const error = parsed?.error;
    return {
      message: typeof error?.message === "string" ? error.message : undefined,
      code: typeof error?.status === "string" ? error.status : undefined,
      detail: trimmed,
    };
  } catch {
    return { detail: trimmed };
  }
}

export async function fetchWithAuth<T>(
  url: string,
  accessToken: string,
  options: RequestInit = {}
): Promise<T> {
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    const parsed = parseGoogleErrorBody(errorText);
    const message = parsed.message ?? `HTTP ${response.status}`;
    console.error("Google API Error:", {
      status: response.status,
      message,
      detail: parsed.detail,
    });
    throw new GoogleApiError({
      status: response.status,
      message,
      code: parsed.code,
      detail: parsed.detail,
    });
  }

  return response.json() as Promise<T>;
}

export async function findExistingSheet(
  accessToken: string,
  folderId?: string | null
): Promise<string | null> {
  const folderFilter = folderId ? ` and '${folderId}' in parents` : "";
  const query = encodeURIComponent(
    `name='${SHEET_NAME}' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false${folderFilter}`
  );
  const url = `https://www.googleapis.com/drive/v3/files?q=${query}&fields=files(id,name)`;
  const data = await fetchWithAuth<{ files: Array<{ id: string }> }>(
    url,
    accessToken
  );
  return data.files?.[0]?.id ?? null;
}

export async function createSheet(accessToken: string): Promise<string> {
  const url = "https://sheets.googleapis.com/v4/spreadsheets";
  const data = await fetchWithAuth<{ spreadsheetId: string }>(
    url,
    accessToken,
    {
      method: "POST",
      body: JSON.stringify({
        properties: { title: SHEET_NAME },
        sheets: [
          { properties: { title: TAB_NAME } },
          { properties: { title: ACCOUNT_TAB } },
          { properties: { title: CATEGORY_TAB } },
          { properties: { title: QUICK_NOTE_TAB } },
          { properties: { title: SETTINGS_TAB } },
        ],
      }),
    }
  );

  await ensureHeaders(accessToken, data.spreadsheetId);
  await ensureAccountsHeaders(accessToken, data.spreadsheetId);
  await ensureCategoriesHeaders(accessToken, data.spreadsheetId);
  await ensureQuickNotesHeaders(accessToken, data.spreadsheetId);
  await ensureSettingsHeaders(accessToken, data.spreadsheetId);
  return data.spreadsheetId;
}

async function moveFileToFolder(
  accessToken: string,
  fileId: string,
  folderId: string
): Promise<void> {
  const metadataUrl = `https://www.googleapis.com/drive/v3/files/${fileId}?fields=parents`;
  const metadata = await fetchWithAuth<{ parents?: string[] }>(
    metadataUrl,
    accessToken
  );
  const parents = metadata.parents ?? [];
  if (parents.length === 1 && parents[0] === folderId) {
    return;
  }
  const removeParents = parents
    .filter((parent) => parent !== folderId)
    .join(",");
  const params = new URLSearchParams({
    addParents: folderId,
    fields: "id,parents",
  });
  if (removeParents) {
    params.set("removeParents", removeParents);
  }
  const url = `https://www.googleapis.com/drive/v3/files/${fileId}?${params.toString()}`;
  await fetchWithAuth(url, accessToken, { method: "PATCH" });
}

export async function ensureHeaders(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${TAB_NAME}!A1:N1?valueInputOption=RAW`;
  await fetchWithAuth(url, accessToken, {
    method: "PUT",
    body: JSON.stringify({ values: [TRANSACTION_HEADERS] }),
  });
}

export async function ensureReimbursementHeader(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${TAB_NAME}!L1:L1?valueInputOption=RAW`;
  await fetchWithAuth(url, accessToken, {
    method: "PUT",
    body: JSON.stringify({ values: [[TRANSACTION_HEADERS[11]]] }),
  });
}

export async function ensurePlaceHeaders(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${TAB_NAME}!M1:N1?valueInputOption=RAW`;
  await fetchWithAuth(url, accessToken, {
    method: "PUT",
    body: JSON.stringify({
      values: [[...TRANSACTION_HEADERS.slice(12, 14)]],
    }),
  });
}

async function ensureAccountsHeaders(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${ACCOUNT_TAB}!A1:C1?valueInputOption=RAW`;
  await fetchWithAuth(url, accessToken, {
    method: "PUT",
    body: JSON.stringify({ values: [ACCOUNT_HEADER_ROW] }),
  });
}

async function ensureCategoriesHeaders(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${CATEGORY_TAB}!A1:D1?valueInputOption=RAW`;
  await fetchWithAuth(url, accessToken, {
    method: "PUT",
    body: JSON.stringify({ values: [CATEGORY_HEADER_ROW] }),
  });
}

async function ensureQuickNotesHeaders(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const range = encodeA1Range(QUICK_NOTE_TAB, "A1:N1");
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueInputOption=RAW`;
  await fetchWithAuth(url, accessToken, {
    method: "PUT",
    body: JSON.stringify({ values: [QUICK_NOTE_HEADERS] }),
  });
}

async function ensureSettingsHeaders(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${SETTINGS_TAB}!A1:C1?valueInputOption=RAW`;
  await fetchWithAuth(url, accessToken, {
    method: "PUT",
    body: JSON.stringify({ values: [SETTINGS_HEADER_ROW] }),
  });
}

async function ensureAccountsSheet(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const existing = await getSheetTabId(accessToken, spreadsheetId, ACCOUNT_TAB);
  if (existing === null) {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`;
    await fetchWithAuth(url, accessToken, {
      method: "POST",
      body: JSON.stringify({
        requests: [{ addSheet: { properties: { title: ACCOUNT_TAB } } }],
      }),
    });
  }
  await ensureAccountsHeaders(accessToken, spreadsheetId);
}

async function ensureCategoriesSheet(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const existing = await getSheetTabId(
    accessToken,
    spreadsheetId,
    CATEGORY_TAB
  );
  if (existing === null) {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`;
    await fetchWithAuth(url, accessToken, {
      method: "POST",
      body: JSON.stringify({
        requests: [{ addSheet: { properties: { title: CATEGORY_TAB } } }],
      }),
    });
  }
  await ensureCategoriesHeaders(accessToken, spreadsheetId);
}

async function ensureSettingsSheet(
  accessToken: string,
  spreadsheetId: string
): Promise<void> {
  const existing = await getSheetTabId(accessToken, spreadsheetId, SETTINGS_TAB);
  if (existing === null) {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`;
    await fetchWithAuth(url, accessToken, {
      method: "POST",
      body: JSON.stringify({
        requests: [{ addSheet: { properties: { title: SETTINGS_TAB } } }],
      }),
    });
  }
  await ensureSettingsHeaders(accessToken, spreadsheetId);
}

export async function ensureSheet(
  accessToken: string,
  folderId?: string | null
): Promise<string> {
  const existing = await findExistingSheet(accessToken, folderId);
  if (existing) {
    await ensureHeaders(accessToken, existing);
    await ensureAccountsSheet(accessToken, existing);
    await ensureCategoriesSheet(accessToken, existing);
    await ensureSettingsSheet(accessToken, existing);
    return existing;
  }
  const created = await createSheet(accessToken);
  if (folderId) {
    await moveFileToFolder(accessToken, created, folderId);
  }
  return created;
}

export async function getSheetTabId(
  accessToken: string,
  spreadsheetId: string,
  title: string = TAB_NAME
): Promise<number | null> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets(properties(sheetId,title))`;
  const data = await fetchWithAuth<{
    sheets: Array<{ properties: { sheetId: number; title: string } }>;
  }>(url, accessToken);
  const match = data.sheets.find((sheet) => sheet.properties.title === title);
  return match?.properties.sheetId ?? null;
}

export async function appendTransaction(
  accessToken: string,
  spreadsheetId: string,
  transaction: TransactionRecord
): Promise<number | null> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${TAB_NAME}!A:N:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
  const values = [serializeTransactionRowForUserEntered(transaction)];

  const data = await fetchWithAuth<{ updates?: { updatedRange?: string } }>(
    url,
    accessToken,
    {
      method: "POST",
      body: JSON.stringify({ values }),
    }
  );

  const updatedRange = data.updates?.updatedRange;
  if (!updatedRange) {
    return null;
  }
  return parseRowFromRange(updatedRange);
}

export async function readTransactionIdMap(
  accessToken: string,
  spreadsheetId: string
): Promise<Map<string, number>> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${TAB_NAME}!K2:K`;
  const data = await fetchWithAuth<{ values?: string[][] }>(url, accessToken);
  const map = new Map<string, number>();
  const values = data.values ?? [];
  for (let index = 0; index < values.length; index += 1) {
    const row = values[index] ?? [];
    const rawValue = row[0];
    if (!rawValue) {
      continue;
    }
    const id = String(rawValue).trim();
    if (!id) {
      continue;
    }
    const existingRow = map.get(id);
    if (existingRow !== undefined) {
      throw new DuplicateTransactionIdError(
        id,
        existingRow,
        index + 2,
      );
    }
    map.set(id, index + 2);
  }
  return map;
}

export async function deleteRow(
  accessToken: string,
  spreadsheetId: string,
  sheetTabId: number,
  rowIndex: number
): Promise<void> {
  if (rowIndex <= 1) {
    throw new Error("Refusing to delete header row");
  }
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`;
  await fetchWithAuth(url, accessToken, {
    method: "POST",
    body: JSON.stringify({
      requests: [
        {
          deleteDimension: {
            range: {
              sheetId: sheetTabId,
              dimension: "ROWS",
              startIndex: rowIndex - 1,
              endIndex: rowIndex,
            },
          },
        },
      ],
    }),
  });
}

export async function updateRow(
  accessToken: string,
  spreadsheetId: string,
  rowIndex: number,
  transaction: TransactionRecord
): Promise<void> {
  if (rowIndex <= 1) {
    throw new Error("Refusing to update header row");
  }

  const values = [serializeTransactionRowForUserEntered(transaction)];

  const range = `${TAB_NAME}!A${rowIndex}:N${rowIndex}`;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`;

  await fetchWithAuth(url, accessToken, {
    method: "PUT",
    body: JSON.stringify({ values }),
  });
}

type SheetGrid = {
  title: string;
  sheetId: number;
  gridProperties: { columnCount: number };
};

/** Read formulas literally so an apparently blank cell cannot hide user data. */
async function readReceiptRanges(
  accessToken: string,
  spreadsheetId: string,
  row: number,
  transactionId: string,
  receiptRange?: "O1" | "O1:O",
) {
  const params = new URLSearchParams({ valueRenderOption: "FORMULA" });
  const target = receiptRange ? `K${row}:O${row}` : `K${row}`;
  params.append("ranges", `${TAB_NAME}!${target}`);
  if (receiptRange) params.append("ranges", `${TAB_NAME}!${receiptRange}`);
  const data = await fetchWithAuth<{ valueRanges?: { values?: unknown[][] }[] }>(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${params}`,
    accessToken,
  );
  const [current, column] = data.valueRanges ?? [];
  if (!current || (receiptRange && !column)) {
    throw new Error("Could not verify the receipt column in Google Sheets");
  }
  const values = current.values?.[0] ?? [];
  if (String(values[0] ?? "").trim() !== transactionId) {
    throw new Error("Transaction moved in Google Sheets. Retry the receipt update.");
  }
  return { cell: values[4], column: column?.values ?? [] };
}

function receiptCellUpdate(sheetId: number, rowIndex: number, cell: object) {
  return {
    updateCells: {
      start: { sheetId, rowIndex, columnIndex: RECEIPT_COLUMN },
      rows: [{ values: [cell] }],
      fields: "userEnteredValue,textFormatRuns",
    },
  };
}

/** Called under the sheet mutation lock, separately from A:N transaction writes. */
export async function updateReceiptLinks(
  accessToken: string,
  spreadsheetId: string,
  transactionId: string,
  addIds: string[],
  removeIds: string[],
  assertOwnership?: () => Promise<void>,
): Promise<string[]> {
  if (!addIds.every(isReceiptDriveId) || !removeIds.every(isReceiptDriveId)) {
    throw new Error("Invalid receipt file ID");
  }
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}`;
  const [ids, metadata] = await Promise.all([
    readTransactionIdMap(accessToken, spreadsheetId),
    fetchWithAuth<{ sheets: { properties: SheetGrid }[] }>(
      `${url}?fields=sheets(properties(sheetId,title,gridProperties(columnCount)))`,
      accessToken,
    ),
  ]);
  const row = ids.get(transactionId);
  if (!row) throw new Error("Transaction not found in Google Sheets");
  const tab = metadata.sheets.find(
    ({ properties }) => properties.title === TAB_NAME,
  )?.properties;
  const width = tab?.gridProperties?.columnCount;
  if (!tab || !width) throw new Error("Transactions sheet tab unavailable");
  const hasColumn = width > RECEIPT_COLUMN;
  const { cell, column } = await readReceiptRanges(
    accessToken, spreadsheetId, row, transactionId, hasColumn ? "O1" : undefined,
  );
  const header = column[0]?.[0] ?? "";
  const hasHeader = header === RECEIPT_HEADER;
  const previous = parseReceiptLinks(cell);
  // Removing a failed first upload is safe even when O belongs to the user.
  // Retire the local unlink only if none of its links appear in the cell.
  if (!addIds.length && !removeIds.some((id) => String(cell ?? "").includes(receiptDriveUrl(id)))) {
    return previous ?? [];
  }
  if (!previous || (!hasHeader && (header !== "" || previous.length))) {
    throw new Error(RECEIPT_COLUMN_CONFLICT);
  }
  const next = new Set(previous);
  for (const id of addIds) next.add(id);
  for (const id of removeIds) next.delete(id);
  const merged = [...next];
  if (previous.length === merged.length && previous.every((id, index) => id === merged[index])) {
    return merged;
  }

  if (!hasHeader && hasColumn) {
    // Only claim a previously unused column. Recheck K after the extra read.
    const all = await readReceiptRanges(accessToken, spreadsheetId, row, transactionId, "O1:O");
    if (all.column.some(([value]) => (value ?? "") !== "")) {
      throw new Error(RECEIPT_COLUMN_CONFLICT);
    }
  }

  const requests = [];
  if (!hasColumn) {
    requests.push({
      appendDimension: {
        sheetId: tab.sheetId,
        dimension: "COLUMNS",
        length: RECEIPT_COLUMN + 1 - width,
      },
    });
  }
  if (!hasHeader) {
    requests.push(receiptCellUpdate(tab.sheetId, 0, {
      userEnteredValue: { stringValue: RECEIPT_HEADER },
    }));
  }
  requests.push(receiptCellUpdate(tab.sheetId, row - 1, receiptLinkCell(merged)));
  await assertOwnership?.();
  await fetchWithAuth(`${url}:batchUpdate`, accessToken, {
    method: "POST",
    body: JSON.stringify({ requests }),
  });
  return merged;
}

function parseRowFromRange(range: string): number | null {
  const match = range.match(/!A(\d+):/);
  if (!match) {
    return null;
  }
  return Number.parseInt(match[1], 10);
}

const CATEGORY_TYPES = ["expense", "income", "transfer"] as const;

type CategoryType = (typeof CATEGORY_TYPES)[number];

function _normalizeStringList(values: string[]): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const item of values) {
    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    next.push(trimmed);
  }
  return next;
}

function parseAccounts(rows: string[][]): AccountItem[] | null {
  const items: AccountItem[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const name = row[0]?.trim();
    if (!name) continue;

    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const icon = row[1]?.trim() || undefined;
    const color = row[2]?.trim() || undefined;

    items.push({
      name,
      icon: icon || DEFAULT_ACCOUNT_ICON,
      color: color || DEFAULT_ACCOUNT_COLOR,
    });
  }

  return items.length > 0 ? items : null;
}

function parseCategories(rows: string[][]): CategoryConfigWithMeta | null {
  const result: CategoryConfigWithMeta = {
    expense: [],
    income: [],
    transfer: [],
  };
  const seen: Record<CategoryType, Set<string>> = {
    expense: new Set(),
    income: new Set(),
    transfer: new Set(),
  };

  for (const row of rows) {
    const rawType = row[0]?.trim().toLowerCase();
    const name = row[1]?.trim();
    if (!rawType || !name) {
      continue;
    }
    if (!CATEGORY_TYPES.includes(rawType as CategoryType)) {
      continue;
    }
    const type = rawType as CategoryType;
    const key = name.toLowerCase();
    if (seen[type].has(key)) {
      continue;
    }
    seen[type].add(key);

    const icon = row[2]?.trim() || undefined;
    const color = row[3]?.trim() || undefined;

    result[type].push({
      name,
      icon:
        icon || SUGGESTED_CATEGORY_ICONS[name] || DEFAULT_CATEGORY_ICONS[type],
      color:
        color ||
        SUGGESTED_CATEGORY_COLORS[name] ||
        DEFAULT_CATEGORY_COLORS[type],
    });
  }

  const hasAny =
    result.expense.length > 0 ||
    result.income.length > 0 ||
    result.transfer.length > 0;
  return hasAny ? result : null;
}

function parseAnalyticsBaseCurrency(rows: string[][]): AnalyticsBaseCurrencySetting | null {
  for (const row of rows) {
    if (row[0]?.trim() !== ANALYTICS_BASE_CURRENCY_KEY) {
      continue;
    }
    const currency = row[1]?.trim();
    const updatedAt = row[2]?.trim();
    if (
      isCurrency(currency) &&
      typeof updatedAt === "string" &&
      Number.isFinite(Date.parse(updatedAt))
    ) {
      return { currency, updatedAt };
    }
  }
  return null;
}

export async function readAnalyticsBaseCurrencySetting(
  accessToken: string,
  spreadsheetId: string
): Promise<AnalyticsBaseCurrencySetting | null> {
  if ((await getSheetTabId(accessToken, spreadsheetId, SETTINGS_TAB)) === null) {
    return null;
  }
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${SETTINGS_TAB}!A2:C`;
  const data = await fetchWithAuth<{ values?: string[][] }>(url, accessToken);
  return parseAnalyticsBaseCurrency(data.values ?? []);
}

export async function writeAnalyticsBaseCurrencySetting(
  accessToken: string,
  spreadsheetId: string,
  setting: AnalyticsBaseCurrencySetting
): Promise<void> {
  await ensureSettingsSheet(accessToken, spreadsheetId);
  const readUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${SETTINGS_TAB}!A2:C`;
  const data = await fetchWithAuth<{ values?: string[][] }>(readUrl, accessToken);
  const rows = data.values ?? [];
  const existingIndex = rows.findIndex(
    (row) => row[0]?.trim() === ANALYTICS_BASE_CURRENCY_KEY
  );
  const values = [
    [ANALYTICS_BASE_CURRENCY_KEY, setting.currency, setting.updatedAt],
  ];

  if (existingIndex >= 0) {
    const rowNumber = existingIndex + 2;
    const range = `${SETTINGS_TAB}!A${rowNumber}:C${rowNumber}`;
    await fetchWithAuth(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueInputOption=RAW`,
      accessToken,
      {
        method: "PUT",
        body: JSON.stringify({ values }),
      }
    );
    return;
  }

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${SETTINGS_TAB}!A:C:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
  await fetchWithAuth(url, accessToken, {
    method: "POST",
    body: JSON.stringify({ values }),
  });
}

function parseAnalyticsBigSpendingThreshold(
  rows: string[][]
): AnalyticsBigSpendingThresholdSetting | null {
  const row = rows.find(
    (candidate) =>
      candidate[0]?.trim() === ANALYTICS_BIG_SPENDING_THRESHOLD_KEY
  );
  if (!row) return null;
  const updatedAt = row[2]?.trim();
  try {
    const value = JSON.parse(row[1] ?? "") as {
      amount?: unknown;
      currency?: unknown;
    };
    if (
      !isCurrency(value.currency) ||
      !(
        value.amount === null ||
        (typeof value.amount === "number" &&
          Number.isFinite(value.amount) &&
          value.amount > 0)
      ) ||
      typeof updatedAt !== "string" ||
      !Number.isFinite(Date.parse(updatedAt))
    ) {
      return null;
    }
    return { amount: value.amount, currency: value.currency, updatedAt };
  } catch {
    return null;
  }
}

export async function readAnalyticsBigSpendingThresholdSetting(
  accessToken: string,
  spreadsheetId: string
): Promise<AnalyticsBigSpendingThresholdSetting | null> {
  if ((await getSheetTabId(accessToken, spreadsheetId, SETTINGS_TAB)) === null) {
    return null;
  }
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${SETTINGS_TAB}!A2:C`;
  const data = await fetchWithAuth<{ values?: string[][] }>(url, accessToken);
  return parseAnalyticsBigSpendingThreshold(data.values ?? []);
}

export async function writeAnalyticsBigSpendingThresholdSetting(
  accessToken: string,
  spreadsheetId: string,
  setting: AnalyticsBigSpendingThresholdSetting
): Promise<void> {
  await ensureSettingsSheet(accessToken, spreadsheetId);
  const readUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${SETTINGS_TAB}!A2:C`;
  const data = await fetchWithAuth<{ values?: string[][] }>(readUrl, accessToken);
  const rows = data.values ?? [];
  const existingIndex = rows.findIndex(
    (row) => row[0]?.trim() === ANALYTICS_BIG_SPENDING_THRESHOLD_KEY
  );
  const values = [
    [
      ANALYTICS_BIG_SPENDING_THRESHOLD_KEY,
      JSON.stringify({ amount: setting.amount, currency: setting.currency }),
      setting.updatedAt,
    ],
  ];

  if (existingIndex >= 0) {
    const rowNumber = existingIndex + 2;
    const range = `${SETTINGS_TAB}!A${rowNumber}:C${rowNumber}`;
    await fetchWithAuth(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueInputOption=RAW`,
      accessToken,
      {
        method: "PUT",
        body: JSON.stringify({ values }),
      }
    );
    return;
  }

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${SETTINGS_TAB}!A:C:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
  await fetchWithAuth(url, accessToken, {
    method: "POST",
    body: JSON.stringify({ values }),
  });
}

async function clearRange(
  accessToken: string,
  spreadsheetId: string,
  range: string
): Promise<void> {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}:clear`;
  await fetchWithAuth(url, accessToken, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function readOnboardingConfig(
  accessToken: string,
  spreadsheetId: string
): Promise<{
  accounts?: AccountItem[];
  categories?: CategoryConfigWithMeta;
  analyticsBaseCurrency?: AnalyticsBaseCurrencySetting;
  analyticsBigSpendingThreshold?: AnalyticsBigSpendingThresholdSetting;
} | null> {
  let accounts: AccountItem[] | null = null;
  let categories: CategoryConfigWithMeta | null = null;
  let analyticsBaseCurrency: AnalyticsBaseCurrencySetting | null = null;
  let analyticsBigSpendingThreshold: AnalyticsBigSpendingThresholdSetting | null = null;

  try {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${ACCOUNT_TAB}!A2:C`;
    const data = await fetchWithAuth<{ values?: string[][] }>(url, accessToken);
    accounts = parseAccounts(data.values ?? []);
  } catch {
    accounts = null;
  }

  try {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${CATEGORY_TAB}!A2:D`;
    const data = await fetchWithAuth<{ values?: string[][] }>(url, accessToken);
    categories = parseCategories(data.values ?? []);
  } catch {
    categories = null;
  }

  try {
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${SETTINGS_TAB}!A2:C`;
    const data = await fetchWithAuth<{ values?: string[][] }>(url, accessToken);
    const rows = data.values ?? [];
    analyticsBaseCurrency = parseAnalyticsBaseCurrency(rows);
    analyticsBigSpendingThreshold = parseAnalyticsBigSpendingThreshold(rows);
  } catch {
    analyticsBaseCurrency = null;
    analyticsBigSpendingThreshold = null;
  }

  if (
    !accounts &&
    !categories &&
    !analyticsBaseCurrency &&
    !analyticsBigSpendingThreshold
  ) {
    return null;
  }
  return {
    ...(accounts ? { accounts } : {}),
    ...(categories ? { categories } : {}),
    ...(analyticsBaseCurrency ? { analyticsBaseCurrency } : {}),
    ...(analyticsBigSpendingThreshold
      ? { analyticsBigSpendingThreshold }
      : {}),
  };
}

type OnboardingConfigUpdates = {
  accounts?: AccountItem[];
  categories?: CategoryConfigWithMeta;
  analyticsBaseCurrency?: AnalyticsBaseCurrencySetting;
  analyticsBigSpendingThreshold?: AnalyticsBigSpendingThresholdSetting;
};

export async function writeOnboardingConfig(
  accessToken: string,
  spreadsheetId: string,
  updates: OnboardingConfigUpdates
): Promise<void> {
  if (
    !updates.accounts &&
    !updates.categories &&
    !updates.analyticsBaseCurrency &&
    !updates.analyticsBigSpendingThreshold
  ) {
    return;
  }

  if (updates.accounts) {
    // Normalize and dedupe accounts
    const seen = new Set<string>();
    const normalizedAccounts = updates.accounts.filter((item) => {
      const key = item.name.trim().toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    await ensureAccountsSheet(accessToken, spreadsheetId);
    await clearRange(accessToken, spreadsheetId, `${ACCOUNT_TAB}!A2:C`);
    if (normalizedAccounts.length > 0) {
      const range = `${ACCOUNT_TAB}!A2:C${normalizedAccounts.length + 1}`;
      await fetchWithAuth(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueInputOption=RAW`,
        accessToken,
        {
          method: "PUT",
          body: JSON.stringify({
            values: normalizedAccounts.map((item) => [
              item.name.trim(),
              item.icon || "",
              item.color || "",
            ]),
          }),
        }
      );
    }
  }

  if (updates.categories) {
    const rows: string[][] = [];
    (["expense", "income", "transfer"] as const).forEach((type) => {
      const seen = new Set<string>();
      updates.categories?.[type].forEach((item) => {
        const key = item.name.trim().toLowerCase();
        if (!key || seen.has(key)) return;
        seen.add(key);
        rows.push([type, item.name.trim(), item.icon || "", item.color || ""]);
      });
    });
    await ensureCategoriesSheet(accessToken, spreadsheetId);
    await clearRange(accessToken, spreadsheetId, `${CATEGORY_TAB}!A2:D`);
    if (rows.length > 0) {
      const range = `${CATEGORY_TAB}!A2:D${rows.length + 1}`;
      await fetchWithAuth(
        `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueInputOption=RAW`,
        accessToken,
        {
          method: "PUT",
          body: JSON.stringify({ values: rows }),
        }
      );
    }
  }

  if (updates.analyticsBaseCurrency) {
    await writeAnalyticsBaseCurrencySetting(
      accessToken,
      spreadsheetId,
      updates.analyticsBaseCurrency
    );
  }

  if (updates.analyticsBigSpendingThreshold) {
    await writeAnalyticsBigSpendingThresholdSetting(
      accessToken,
      spreadsheetId,
      updates.analyticsBigSpendingThreshold
    );
  }
}

export async function listFolders(
  accessToken: string,
  parentId: string = "root"
): Promise<{ id: string; name: string }[]> {
  const query = encodeURIComponent(
    `mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`
  );
  const url = `https://www.googleapis.com/drive/v3/files?q=${query}&fields=files(id,name)&orderBy=name`;
  const data = await fetchWithAuth<{
    files: Array<{ id: string; name: string }>;
  }>(url, accessToken);
  return data.files ?? [];
}

async function readTransactionRows(
  accessToken: string,
  spreadsheetId: string,
  startRow: number,
  endRow: number,
  signal?: AbortSignal,
): Promise<unknown[][]> {
  const read = async (endColumn: "N" | "O") => {
    const range = `${TAB_NAME}!A${startRow}:${endColumn}${endRow}`;
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`;
    const data = await fetchWithAuth<{ values?: unknown[][] }>(url, accessToken, { signal });
    return data.values ?? [];
  };
  try {
    return await read("O");
  } catch (error) {
    // A manually trimmed grid can end at N. Never grow it during a read.
    if (
      error instanceof GoogleApiError &&
      error.status === 400 &&
      /exceeds grid limits/i.test(error.message)
    ) {
      return read("N");
    }
    throw error;
  }
}

export async function getRecentTransactions(
  accessToken: string,
  spreadsheetId: string,
  limit: number = 50
): Promise<TransactionRecord[]> {
  // 1. Get the number of rows (using column K as a proxy for data existence)
  const countUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${TAB_NAME}!K2:K`;
  const countData = await fetchWithAuth<{ values?: string[][] }>(
    countUrl,
    accessToken
  );
  const totalRows = countData.values?.length ?? 0;

  if (totalRows === 0) {
    return [];
  }

  // 2. Calculate the range to fetch
  // Data starts at row 2. Last row index is totalRows + 1.
  const lastRowIndex = totalRows + 1;
  const startRowIndex = Math.max(2, lastRowIndex - limit + 1);
  const rows = await readTransactionRows(
    accessToken, spreadsheetId, startRowIndex, lastRowIndex,
  );

  // 3. Parse and reverse (newest first)
  return rows
    .flatMap((row, index) => {
      if (!rowHasTransactionData(row)) return [];
      return [{
        ...parseTransactionRow(row, startRowIndex + index),
        sheetId: spreadsheetId,
      }];
    })
    .reverse();
}

type TransactionHistorySnapshotOptions = {
  chunkSize?: number;
  signal?: AbortSignal;
};

type TransactionHistoryBoundary = {
  dateValues: unknown[][];
  idValues: unknown[][];
  sourceLastRow: number;
};

async function readTransactionHistoryBoundary(
  accessToken: string,
  spreadsheetId: string,
  signal?: AbortSignal,
): Promise<TransactionHistoryBoundary> {
  const countUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${TAB_NAME}!K2:K`;
  const countData = await fetchWithAuth<{ values?: unknown[][] }>(
    countUrl,
    accessToken,
    { signal },
  );
  // Column K is authoritative for stable IDs. Column A keeps older rows that
  // predate IDs visible, including legacy rows at the end of a Sheet.
  const legacyCountUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${TAB_NAME}!A2:A`;
  const legacyCountData = await fetchWithAuth<{ values?: unknown[][] }>(
    legacyCountUrl,
    accessToken,
    { signal },
  );
  const idValues = countData.values ?? [];
  const dateValues = legacyCountData.values ?? [];
  return {
    idValues,
    dateValues,
    sourceLastRow: Math.max(idValues.length, dateValues.length) + 1,
  };
}

function transactionHistoryBoundaryMatches(
  left: TransactionHistoryBoundary,
  right: TransactionHistoryBoundary,
): boolean {
  return (
    left.sourceLastRow === right.sourceLastRow &&
    JSON.stringify(left.idValues) === JSON.stringify(right.idValues) &&
    JSON.stringify(left.dateValues) === JSON.stringify(right.dateValues)
  );
}

function rowHasTransactionData(row: unknown[]): boolean {
  return row.some(
    (value, index) =>
      index < RECEIPT_COLUMN &&
      value !== null &&
      value !== undefined &&
      (typeof value !== "string" || value.trim().length > 0),
  );
}

async function downloadTransactionHistorySnapshot(
  accessToken: string,
  spreadsheetId: string,
  options: TransactionHistorySnapshotOptions,
): Promise<TransactionHistorySnapshot | null> {
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 500));
  const capturedAt = new Date().toISOString();
  const startingBoundary = await readTransactionHistoryBoundary(
    accessToken,
    spreadsheetId,
    options.signal,
  );
  const { sourceLastRow } = startingBoundary;
  const records = [];
  const rowByRecordId = new Map<string, number>();
  let duplicateError: DuplicateTransactionIdError | null = null;

  for (let startRow = 2; startRow <= sourceLastRow; startRow += chunkSize) {
    const endRow = Math.min(sourceLastRow, startRow + chunkSize - 1);
    const rows = await readTransactionRows(
      accessToken, spreadsheetId, startRow, endRow, options.signal,
    );
    for (const [offset, row] of rows.entries()) {
      if (!rowHasTransactionData(row)) {
        continue;
      }
      const rowNumber = startRow + offset;
      const transaction = parseTransactionRow(row, rowNumber);
      const firstRow = rowByRecordId.get(transaction.id);
      if (firstRow !== undefined) {
        duplicateError ??= new DuplicateTransactionIdError(
          transaction.id,
          firstRow,
          rowNumber,
        );
        continue;
      }
      rowByRecordId.set(transaction.id, rowNumber);
      records.push(
        createCachedTransactionRecord(
          { ...transaction, sheetId: spreadsheetId },
          spreadsheetId,
          capturedAt,
        ),
      );
    }
  }

  const endingBoundary = await readTransactionHistoryBoundary(
    accessToken,
    spreadsheetId,
    options.signal,
  );
  if (!transactionHistoryBoundaryMatches(startingBoundary, endingBoundary)) {
    return null;
  }
  if (duplicateError) {
    throw duplicateError;
  }

  return {
    records,
    meta: {
      sheetId: spreadsheetId,
      capturedAt,
      sourceLastRow,
      rowCount: records.length,
    },
  };
}

export async function getTransactionHistorySnapshot(
  accessToken: string,
  spreadsheetId: string,
  options: TransactionHistorySnapshotOptions = {},
): Promise<TransactionHistorySnapshot> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const snapshot = await downloadTransactionHistorySnapshot(
      accessToken,
      spreadsheetId,
      options,
    );
    if (snapshot) {
      return snapshot;
    }
  }
  throw new TransactionHistoryChangedError();
}

export async function readTransactionById(
  accessToken: string,
  spreadsheetId: string,
  id: string
): Promise<TransactionRecord | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const rowIndex = (
      await readTransactionIdMap(accessToken, spreadsheetId)
    ).get(id);
    if (rowIndex === undefined) {
      return null;
    }

    const [row] = await readTransactionRows(
      accessToken, spreadsheetId, rowIndex, rowIndex,
    );
    if (!row) {
      continue;
    }

    const transaction = parseTransactionRow(row, rowIndex);
    if (transaction.id === id) {
      return {
        ...transaction,
        sheetId: spreadsheetId,
      };
    }
  }

  return null;
}

function finiteSheetAmount(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

export async function readLinkedReimbursements(
  accessToken: string,
  spreadsheetId: string,
  sourceId: string
): Promise<ReimbursementLedgerRow[]> {
  const params = new URLSearchParams();
  params.append("ranges", `${TAB_NAME}!B2:C`);
  params.append("ranges", `${TAB_NAME}!H2:L`);
  params.set("valueRenderOption", "UNFORMATTED_VALUE");
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${params.toString()}`;
  const data = await fetchWithAuth<{
    valueRanges?: Array<{ values?: unknown[][] }>;
  }>(url, accessToken);
  const typeAndAmountRows = data.valueRanges?.[0]?.values ?? [];
  const linkedFieldRows = data.valueRanges?.[1]?.values ?? [];
  const rowCount = Math.max(typeAndAmountRows.length, linkedFieldRows.length);
  const rows: ReimbursementLedgerRow[] = [];

  for (let offset = 0; offset < rowCount; offset += 1) {
    const [type, amountRaw] = typeAndAmountRows[offset] ?? [];
    const [currencyRaw, _account, _forValue, idRaw, relationRaw] =
      linkedFieldRows[offset] ?? [];
    const amount = finiteSheetAmount(amountRaw);
    const id = String(idRaw ?? "").trim();
    const relation = String(relationRaw ?? "").trim();

    if (
      type !== "income" ||
      amount === null ||
      id.length === 0 ||
      relation !== sourceId
    ) {
      continue;
    }

    rows.push({
      id,
      type,
      amount,
      currency: String(currencyRaw ?? "").trim(),
      reimbursesTransactionId: relation,
      status: "synced",
      sheetRow: offset + 2,
    });
  }

  return rows;
}
