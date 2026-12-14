import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendTransaction,
  DuplicateTransactionIdError,
  ensureHeaders,
  ensurePlaceHeaders,
  ensureReimbursementHeader,
  getTransactionHistorySnapshot,
  getRecentTransactions,
  readLinkedReimbursements,
  readTransactionById,
  readTransactionIdMap,
  updateReceiptLinks,
  updateRow,
} from "./google";
import {
  appendTransaction as appendMockTransaction,
  ensurePlaceHeaders as ensureMockPlaceHeaders,
  ensureReimbursementHeader as ensureMockReimbursementHeader,
  getRecentTransactions as getRecentMockTransactions,
  getTransactionHistorySnapshot as getMockTransactionHistorySnapshot,
  readLinkedReimbursements as readLinkedMockReimbursements,
  readTransactionById as readMockTransactionById,
  updateRow as updateMockRow,
} from "./mock/mockGoogle";
import { clearMockData } from "./mock/mockStorage";
import { TRANSACTION_HEADERS } from "./transactionRows";
import type { TransactionRecord } from "./types";

const ACCESS_TOKEN = "access-token";
const SHEET_ID = "sheet-id";
const RECEIPT_A = "https://drive.google.com/file/d/photo_A/view";
const RECEIPT_B = "https://drive.google.com/file/d/photo-B/view";
const BOTH_RECEIPTS = `${RECEIPT_A}\n${RECEIPT_B}`;

const legacyRow = [
  "2026-08-15T09:00:00.000Z",
  "expense",
  100,
  "Dining",
  "Cafe",
  "2026-08-15T09:00:00.000Z",
  "PWA",
  "THB",
  "Cash",
  "Me",
  "expense-1",
];

const numericSheetRow = [
  46249 + (9 * 60 + 30) / (24 * 60),
  "income",
  40,
  "Reimbursement",
  "Cafe",
  46249 + (10 * 60 * 60 + 45 * 60 + 30) / (24 * 60 * 60),
  "PWA",
  "THB",
  "Bank",
  "Me",
  "income-1",
  "expense-1",
  "google",
  "central-cafe",
];

function transaction(
  overrides: Partial<TransactionRecord> = {},
): TransactionRecord {
  return {
    id: "income-1",
    type: "income",
    amount: 40,
    category: "Reimbursement",
    note: "Cafe",
    date: "2026-08-15T10:00:00.000Z",
    createdAt: "2026-08-15T10:00:00.000Z",
    updatedAt: "2026-08-15T10:00:00.000Z",
    currency: "THB",
    account: "Bank",
    for: "Me",
    status: "pending",
    reimbursesTransactionId: "expense-1",
    ...overrides,
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function requestAt(fetchMock: ReturnType<typeof vi.fn>, index: number) {
  return fetchMock.mock.calls[index] as [string, RequestInit];
}

describe("Google transaction Sheet APIs", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("creates A:N headers while narrow upgraders write only L and M/N", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(jsonResponse({ updatedCells: 12 })),
      );
    vi.stubGlobal("fetch", fetchMock);

    await ensureHeaders(ACCESS_TOKEN, SHEET_ID);
    await ensureReimbursementHeader(ACCESS_TOKEN, SHEET_ID);
    await ensurePlaceHeaders(ACCESS_TOKEN, SHEET_ID);

    const [headersUrl, headersInit] = requestAt(fetchMock, 0);
    expect(headersUrl).toBe(
      "https://sheets.googleapis.com/v4/spreadsheets/sheet-id/values/Transactions!A1:N1?valueInputOption=RAW",
    );
    expect(headersInit).toMatchObject({
      method: "PUT",
      body: JSON.stringify({ values: [TRANSACTION_HEADERS] }),
    });

    const [upgradeUrl, upgradeInit] = requestAt(fetchMock, 1);
    expect(upgradeUrl).toBe(
      "https://sheets.googleapis.com/v4/spreadsheets/sheet-id/values/Transactions!L1:L1?valueInputOption=RAW",
    );
    expect(upgradeInit).toMatchObject({
      method: "PUT",
      body: JSON.stringify({ values: [["Reimburses Id"]] }),
    });

    const [placeUrl, placeInit] = requestAt(fetchMock, 2);
    expect(placeUrl).toBe(
      "https://sheets.googleapis.com/v4/spreadsheets/sheet-id/values/Transactions!M1:N1?valueInputOption=RAW",
    );
    expect(placeInit).toMatchObject({
      method: "PUT",
      body: JSON.stringify({ values: [["Place Provider", "Place ID"]] }),
    });
  });

  it("appends with USER_ENTERED so dates stay native while formula-like notes are literal", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        updates: { updatedRange: "Transactions!A8:N8" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const row = await appendTransaction(
      ACCESS_TOKEN,
      SHEET_ID,
      transaction({
        note: "=IMPORTXML(\"https://example.com\", \"//title\")",
        receiptDriveIds: ["photo_A"],
        place: { provider: "google", placeId: "central-cafe" },
      }),
    );

    expect(row).toBe(8);
    const [url, init] = requestAt(fetchMock, 0);
    expect(url).toBe(
      "https://sheets.googleapis.com/v4/spreadsheets/sheet-id/values/Transactions!A:N:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      values: [
        [
          "2026-08-15T10:00:00.000Z",
          "income",
          40,
          "Reimbursement",
          '\'=IMPORTXML("https://example.com", "//title")',
          "2026-08-15T10:00:00.000Z",
          "PWA",
          "THB",
          "Bank",
          "Me",
          "income-1",
          "expense-1",
          "google",
          "central-cafe",
        ],
      ],
    });
  });

  it("updates A:N with typed dates/numbers and literalizes dangerous text columns", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);

    await updateRow(
      ACCESS_TOKEN,
      SHEET_ID,
      8,
      transaction({
        id: "+income-1",
        receiptDriveIds: ["photo_A"],
        amount: 55,
        category: "=Category",
        note: " \t+note",
        currency: "\u0000-THB",
        account: "\r@Bank",
        for: "\n=Me",
        reimbursesTransactionId: "-expense-1",
        place: {
          provider: "google",
          placeId: "\u0000@central-cafe",
        },
      }),
    );

    const [url, init] = requestAt(fetchMock, 0);
    expect(url).toBe(
      "https://sheets.googleapis.com/v4/spreadsheets/sheet-id/values/Transactions!A8%3AN8?valueInputOption=USER_ENTERED",
    );
    const body = JSON.parse(String(init.body)) as { values: unknown[][] };
    expect(body.values).toHaveLength(1);
    expect(body.values[0]).toHaveLength(14);
    expect(body.values[0][0]).toBe("2026-08-15T10:00:00.000Z");
    expect(body.values[0][1]).toBe("income");
    expect(body.values[0][2]).toBe(55);
    expect(typeof body.values[0][2]).toBe("number");
    expect(body.values[0][3]).toBe("'=Category");
    expect(body.values[0][4]).toBe("' \t+note");
    expect(body.values[0][5]).toBe("2026-08-15T10:00:00.000Z");
    expect(body.values[0][6]).toBe("PWA");
    expect(body.values[0][7]).toBe("'\u0000-THB");
    expect(body.values[0][8]).toBe("'\r@Bank");
    expect(body.values[0][9]).toBe("'\n=Me");
    expect(body.values[0][10]).toBe("'+income-1");
    expect(body.values[0][11]).toBe("'-expense-1");
    expect(body.values[0][12]).toBe("google");
    expect(body.values[0][13]).toBe("'\u0000@central-cafe");
  });

  it("keeps K as the count range, reads recent rows from A:O, and assigns Sheet provenance", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ values: [["expense-1"], ["income-1"]] }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          values: [
            legacyRow,
            [...numericSheetRow, BOTH_RECEIPTS],
          ],
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const records = await getRecentTransactions(ACCESS_TOKEN, SHEET_ID, 50);

    expect(requestAt(fetchMock, 0)[0]).toBe(
      "https://sheets.googleapis.com/v4/spreadsheets/sheet-id/values/Transactions!K2:K",
    );
    expect(requestAt(fetchMock, 1)[0]).toBe(
      "https://sheets.googleapis.com/v4/spreadsheets/sheet-id/values/Transactions!A2:O3?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER",
    );
    expect(records.map(({ id }) => id)).toEqual(["income-1", "expense-1"]);
    expect(records[0]).toMatchObject({
      sheetId: SHEET_ID,
      sheetRow: 3,
      receiptDriveIds: ["photo_A", "photo-B"],
      sheetRowValid: true,
      date: new Date(2026, 7, 15, 9, 30, 0).toISOString(),
      createdAt: new Date(2026, 7, 15, 10, 45, 30).toISOString(),
      updatedAt: new Date(2026, 7, 15, 10, 45, 30).toISOString(),
      reimbursesTransactionId: "expense-1",
      place: { provider: "google", placeId: "central-cafe" },
    });
    expect(records[1]).toMatchObject({
      sheetId: SHEET_ID,
      sheetRow: 2,
      sheetRowValid: true,
      date: "2026-08-15T09:00:00.000Z",
      createdAt: "2026-08-15T09:00:00.000Z",
      updatedAt: "2026-08-15T09:00:00.000Z",
      reimbursesTransactionId: undefined,
    });
  });

  it("downloads a complete history snapshot in bounded chunks and keeps legacy rows read-only", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          values: [["expense-1"], [], ["income-1"], ["expense-4"]],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ values: [[1], [2], [3], [4], [5]] }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          values: [
            legacyRow,
            [...Array(14).fill(""), "Unrelated data"],
            [...numericSheetRow, BOTH_RECEIPTS],
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          values: [
            [
              "2026-08-14T09:00:00.000Z",
              "expense",
              12,
              "Transit",
              "Train",
              "2026-08-14T09:00:00.000Z",
              "PWA",
              "THB",
              "Card",
              "Me",
              "expense-4",
            ],
            [
              "2026-08-13T09:00:00.000Z",
              "expense",
              20,
              "Legacy",
              "Cash purchase",
              "2026-08-13T09:00:00.000Z",
              "PWA",
              "THB",
              "Cash",
              "Me",
              "",
            ],
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          values: [["expense-1"], [], ["income-1"], ["expense-4"]],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ values: [[1], [2], [3], [4], [5]] }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const snapshot = await getTransactionHistorySnapshot(
      ACCESS_TOKEN,
      SHEET_ID,
      { chunkSize: 3 },
    );

    expect(requestAt(fetchMock, 0)[0]).toContain("Transactions!K2:K");
    expect(requestAt(fetchMock, 1)[0]).toContain("Transactions!A2:A");
    expect(requestAt(fetchMock, 2)[0]).toContain("Transactions!A2:O4");
    expect(requestAt(fetchMock, 3)[0]).toContain("Transactions!A5:O6");
    expect(requestAt(fetchMock, 4)[0]).toContain("Transactions!K2:K");
    expect(requestAt(fetchMock, 5)[0]).toContain("Transactions!A2:A");
    expect(snapshot.meta).toMatchObject({
      sheetId: SHEET_ID,
      sourceLastRow: 6,
      rowCount: 4,
    });
    expect(snapshot.records.map(({ id }) => id)).toEqual([
      "expense-1",
      "income-1",
      "expense-4",
      "row-6",
    ]);
    expect(snapshot.records[1]).toMatchObject({
      date: new Date(2026, 7, 15, 9, 30, 0).toISOString(),
      sheetRow: 4,
      canEdit: true,
      receiptDriveIds: ["photo_A", "photo-B"],
      place: { provider: "google", placeId: "central-cafe" },
    });
    expect(snapshot.records[3]).toMatchObject({
      id: "row-6",
      sheetRow: 6,
      canEdit: false,
      searchText: "legacy cash purchase cash",
    });
  });

  it("returns an empty complete snapshot without requesting row chunks", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);

    const snapshot = await getTransactionHistorySnapshot(
      ACCESS_TOKEN,
      SHEET_ID,
    );

    expect(snapshot.records).toEqual([]);
    expect(snapshot.meta).toMatchObject({
      sourceLastRow: 1,
      rowCount: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("retries instead of caching a snapshot whose A/K boundary changed mid-download", async () => {
    const fetchMock = vi
      .fn()
      // First attempt starts with one row.
      .mockResolvedValueOnce(jsonResponse({ values: [["expense-1"]] }))
      .mockResolvedValueOnce(jsonResponse({ values: [[1]] }))
      .mockResolvedValueOnce(jsonResponse({ values: [legacyRow] }))
      // An append appears in the ending fingerprint.
      .mockResolvedValueOnce(
        jsonResponse({ values: [["expense-1"], ["income-1"]] }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [[1], [2]] }))
      // The retry observes and downloads the stable two-row Sheet.
      .mockResolvedValueOnce(
        jsonResponse({ values: [["expense-1"], ["income-1"]] }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [[1], [2]] }))
      .mockResolvedValueOnce(
        jsonResponse({ values: [legacyRow, numericSheetRow] }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ values: [["expense-1"], ["income-1"]] }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [[1], [2]] }));
    vi.stubGlobal("fetch", fetchMock);

    const snapshot = await getTransactionHistorySnapshot(
      ACCESS_TOKEN,
      SHEET_ID,
    );

    expect(snapshot.records.map(({ id }) => id)).toEqual([
      "expense-1",
      "income-1",
    ]);
    expect(snapshot.meta).toMatchObject({
      sourceLastRow: 3,
      rowCount: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(10);
  });

  it("rejects duplicate stable IDs instead of caching an incomplete snapshot", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ values: [["expense-1"], ["expense-1"]] }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [[1], [2]] }))
      .mockResolvedValueOnce(
        jsonResponse({
          values: [
            legacyRow,
            [
              ...legacyRow.slice(0, 3),
              "Duplicate",
              ...legacyRow.slice(4),
            ],
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ values: [["expense-1"], ["expense-1"]] }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [[1], [2]] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      getTransactionHistorySnapshot(ACCESS_TOKEN, SHEET_ID),
    ).rejects.toMatchObject({
      name: "DuplicateTransactionIdError",
      transactionId: "expense-1",
      firstRow: 2,
      duplicateRow: 3,
    });
  });

  it("rejects a stable ID that collides with a synthesized legacy row ID", async () => {
    const legacyWithoutId = [...legacyRow];
    legacyWithoutId[10] = "";
    const stableCollision = [...numericSheetRow];
    stableCollision[10] = "row-2";
    const boundaryIds = [[], ["row-2"]];
    const boundaryDates = [[1], [2]];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ values: boundaryIds }))
      .mockResolvedValueOnce(jsonResponse({ values: boundaryDates }))
      .mockResolvedValueOnce(
        jsonResponse({ values: [legacyWithoutId, stableCollision] }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: boundaryIds }))
      .mockResolvedValueOnce(jsonResponse({ values: boundaryDates }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      getTransactionHistorySnapshot(ACCESS_TOKEN, SHEET_ID),
    ).rejects.toMatchObject({
      name: "DuplicateTransactionIdError",
      transactionId: "row-2",
      firstRow: 2,
      duplicateRow: 3,
    });
  });

  it("passes one abort signal through every history request", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockImplementation((_url, init: RequestInit) => {
      expect(init.signal).toBe(controller.signal);
      controller.abort();
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      getTransactionHistorySnapshot(ACCESS_TOKEN, SHEET_ID, {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("resolves a transaction's current row from column K before reading its A:O values", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ values: [["other-id"], [], ["expense-1"]] }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ values: [[...legacyRow, "parent-expense", "", "", RECEIPT_A]] }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const record = await readTransactionById(
      ACCESS_TOKEN,
      SHEET_ID,
      "expense-1",
    );

    expect(requestAt(fetchMock, 0)[0]).toBe(
      "https://sheets.googleapis.com/v4/spreadsheets/sheet-id/values/Transactions!K2:K",
    );
    expect(requestAt(fetchMock, 1)[0]).toBe(
      "https://sheets.googleapis.com/v4/spreadsheets/sheet-id/values/Transactions!A4:O4?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER",
    );
    expect(record).toMatchObject({
      id: "expense-1",
      date: "2026-08-15T09:00:00.000Z",
      createdAt: "2026-08-15T09:00:00.000Z",
      updatedAt: "2026-08-15T09:00:00.000Z",
      sheetId: SHEET_ID,
      sheetRow: 4,
      reimbursesTransactionId: "parent-expense",
      receiptDriveIds: ["photo_A"],
    });
  });

  it("rejects duplicate nonblank stable IDs with both conflicting K rows", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        values: [["duplicate-id"], [], [" duplicate-id "]],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const failure = await readTransactionIdMap(
      ACCESS_TOKEN,
      SHEET_ID,
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(DuplicateTransactionIdError);
    expect(failure).toMatchObject({
      transactionId: "duplicate-id",
      firstRow: 2,
      duplicateRow: 4,
      message:
        'Duplicate transaction ID "duplicate-id" found in Transactions!K at rows 2 and 4. Remove the duplicate row before syncing.',
    });
  });

  it("re-resolves column K once when a row shift returns a different transaction", async () => {
    const shiftedRow = [...legacyRow];
    shiftedRow[10] = "other-id";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ values: [["other-id"], [], ["expense-1"]] }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [shiftedRow] }))
      .mockResolvedValueOnce(
        jsonResponse({ values: [["other-id"], [], [], ["expense-1"]] }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [legacyRow] }));
    vi.stubGlobal("fetch", fetchMock);

    const record = await readTransactionById(
      ACCESS_TOKEN,
      SHEET_ID,
      "expense-1",
    );

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(requestAt(fetchMock, 1)[0]).toContain("Transactions!A4:O4");
    expect(requestAt(fetchMock, 2)[0]).toContain("Transactions!K2:K");
    expect(requestAt(fetchMock, 3)[0]).toContain("Transactions!A5:O5");
    expect(record).toMatchObject({
      id: "expense-1",
      sheetId: SHEET_ID,
      sheetRow: 5,
    });
  });

  it("returns null when a mismatched row is no longer present in the refreshed ID map", async () => {
    const shiftedRow = [...legacyRow];
    shiftedRow[10] = "other-id";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ values: [["other-id"], [], ["expense-1"]] }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [shiftedRow] }))
      .mockResolvedValueOnce(jsonResponse({ values: [["other-id"]] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      readTransactionById(ACCESS_TOKEN, SHEET_ID, "expense-1"),
    ).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("bounds row-shift recovery to one retry when the second row also mismatches", async () => {
    const firstWrongRow = [...legacyRow];
    firstWrongRow[10] = "other-id";
    const secondWrongRow = [...legacyRow];
    secondWrongRow[10] = "another-id";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ values: [["other-id"], [], ["expense-1"]] }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [firstWrongRow] }))
      .mockResolvedValueOnce(
        jsonResponse({ values: [["other-id"], [], [], ["expense-1"]] }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [secondWrongRow] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      readTransactionById(ACCESS_TOKEN, SHEET_ID, "expense-1"),
    ).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("returns null without a row fetch when the stable ID is absent", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ values: [["other-id"]] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      readTransactionById(ACCESS_TOKEN, SHEET_ID, "missing-id"),
    ).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aligns uneven batch ranges by row offset and skips blank or malformed linked rows", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        valueRanges: [
          {
            range: "Transactions!B2:C7",
            values: [
              ["income", 10],
              ["income", "not-an-amount"],
              [],
              ["expense", 30],
              ["income", -5],
            ],
          },
          {
            range: "Transactions!H2:L7",
            values: [
              ["THB", "Bank", "Me", "child-2", "expense-1"],
              ["THB", "", "", "bad-3", "expense-1"],
              ["THB", "", "", "ghost-4", "expense-1"],
              ["THB", "", "", "expense-5", "expense-1"],
              ["USD", "", "", "child-6", "expense-1"],
              ["THB", "", "", "trailing-7", "expense-1"],
            ],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const rows = await readLinkedReimbursements(
      ACCESS_TOKEN,
      SHEET_ID,
      "expense-1",
    );

    const [rawUrl, init] = requestAt(fetchMock, 0);
    const url = new URL(rawUrl);
    expect(url.origin + url.pathname).toBe(
      "https://sheets.googleapis.com/v4/spreadsheets/sheet-id/values:batchGet",
    );
    expect(url.searchParams.getAll("ranges")).toEqual([
      "Transactions!B2:C",
      "Transactions!H2:L",
    ]);
    expect(url.searchParams.get("valueRenderOption")).toBe(
      "UNFORMATTED_VALUE",
    );
    expect(init?.method).toBeUndefined();
    expect(rows).toEqual([
      {
        id: "child-2",
        type: "income",
        amount: 10,
        currency: "THB",
        reimbursesTransactionId: "expense-1",
        status: "synced",
        sheetRow: 2,
      },
      {
        id: "child-6",
        type: "income",
        amount: -5,
        currency: "USD",
        reimbursesTransactionId: "expense-1",
        status: "synced",
        sheetRow: 6,
      },
    ]);
  });
});

describe("Google Sheet receipt links", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubReceipts({
    ids = [["other"], ["expense-1"]],
    currentId = "expense-1",
    width = 26,
    header = "Receipts",
    existing = "",
    column = [] as unknown[][],
  } = {}) {
    const current = { values: [[currentId, "", "", "", existing]] };
    const properties = { sheetId: 0, title: "Transactions", gridProperties: { columnCount: width } };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ values: ids }))
      .mockResolvedValueOnce(jsonResponse({ sheets: [{ properties }] }))
      .mockResolvedValueOnce(jsonResponse({
        valueRanges: width >= 15 ? [current, { values: [[header]] }] : [current],
      }));
    if (!header && width >= 15) {
      fetchMock.mockResolvedValueOnce(jsonResponse({
        valueRanges: [current, { values: column }],
      }));
    }
    fetchMock.mockResolvedValueOnce(jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function writeAt(fetchMock: ReturnType<typeof vi.fn>, index: number) {
    const [url, init] = requestAt(fetchMock, index);
    expect(url).toBe("https://sheets.googleapis.com/v4/spreadsheets/sheet-id:batchUpdate");
    expect(init.method).toBe("POST");
    return JSON.parse(String(init.body)).requests;
  }

  it("merges the latest remote links with changes and writes clickable URLs only in O", async () => {
    const fetchMock = stubReceipts({
      existing: `${RECEIPT_A}\nhttps://drive.google.com/file/d/removed/view`,
    });
    const assertOwnership = vi.fn(async () => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    const result = await updateReceiptLinks(
      ACCESS_TOKEN, SHEET_ID, "expense-1", ["photo-B", "photo_A"], ["removed"], assertOwnership,
    );
    expect(result).toEqual(["photo_A", "photo-B"]);
    expect(assertOwnership).toHaveBeenCalledTimes(1);
    expect(requestAt(fetchMock, 0)[0]).toContain("Transactions!K2:K");
    const params = new URL(requestAt(fetchMock, 2)[0]).searchParams;
    expect(params.getAll("ranges")).toEqual(["Transactions!K3:O3", "Transactions!O1"]);
    expect(params.get("valueRenderOption")).toBe("FORMULA");
    expect(writeAt(fetchMock, 3)).toEqual([{
      updateCells: {
        start: { sheetId: 0, rowIndex: 2, columnIndex: 14 },
        rows: [{ values: [{
          userEnteredValue: { stringValue: BOTH_RECEIPTS },
          textFormatRuns: [
            { startIndex: 0, format: { link: { uri: RECEIPT_A } } },
            { startIndex: RECEIPT_A.length + 1, format: { link: { uri: RECEIPT_B } } },
          ],
        }] }],
        fields: "userEnteredValue,textFormatRuns",
      },
    }]);
  });

  it("checks an unlabelled column before adding the header and first link atomically", async () => {
    const fetchMock = stubReceipts({ header: "" });
    await updateReceiptLinks(ACCESS_TOKEN, SHEET_ID, "expense-1", ["photo_A"], []);
    expect(new URL(requestAt(fetchMock, 3)[0]).searchParams.getAll("ranges"))
      .toEqual(["Transactions!K3:O3", "Transactions!O1:O"]);
    expect(writeAt(fetchMock, 4)).toMatchObject([
      { updateCells: {
        start: { sheetId: 0, rowIndex: 0, columnIndex: 14 },
        rows: [{ values: [{ userEnteredValue: { stringValue: "Receipts" } }] }],
      } },
      { updateCells: { start: { rowIndex: 2, columnIndex: 14 } } },
    ]);
  });

  it("grows a grid ending at N on the first link", async () => {
    const fetchMock = stubReceipts({ width: 14 });
    await updateReceiptLinks(ACCESS_TOKEN, SHEET_ID, "expense-1", ["photo_A"], []);
    expect(new URL(requestAt(fetchMock, 2)[0]).searchParams.getAll("ranges"))
      .toEqual(["Transactions!K3"]);
    expect(writeAt(fetchMock, 3)).toMatchObject([
      { appendDimension: { sheetId: 0, dimension: "COLUMNS", length: 1 } },
      { updateCells: { start: { rowIndex: 0, columnIndex: 14 } } },
      { updateCells: { start: { rowIndex: 2, columnIndex: 14 } } },
    ]);
  });

  it("lets a failed upload be discarded without modifying an occupied column", async () => {
    const fetchMock = stubReceipts({ header: "Notes", existing: "Do not overwrite" });
    await expect(updateReceiptLinks(ACCESS_TOKEN, SHEET_ID, "expense-1", [], ["missing"])).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("clears text and rich links when the last receipt is removed", async () => {
    const fetchMock = stubReceipts({ existing: RECEIPT_A });
    const result = await updateReceiptLinks(ACCESS_TOKEN, SHEET_ID, "expense-1", [], ["photo_A"]);
    expect(result).toEqual([]);
    expect(writeAt(fetchMock, 3)).toEqual([{
      updateCells: {
        start: { sheetId: 0, rowIndex: 2, columnIndex: 14 },
        rows: [{ values: [{}] }],
        fields: "userEnteredValue,textFormatRuns",
      },
    }]);
  });

  it("does not duplicate links or repeat a successful write on retry", async () => {
    const fetchMock = stubReceipts({ existing: BOTH_RECEIPTS });
    const result = await updateReceiptLinks(ACCESS_TOKEN, SHEET_ID, "expense-1", ["photo_A"], ["gone"]);
    expect(result).toEqual(["photo_A", "photo-B"]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    [{ ids: [["other"]] }, /not found/],
    [{ ids: [["expense-1"], ["expense-1"]] }, /Duplicate transaction ID/],
    [{ currentId: "moved" }, /moved/],
    [{ header: "My notes" }, /column O/],
    [{ header: "", existing: RECEIPT_A }, /column O/],
    [{ header: "", column: [[], [], [], ["=A5"]] }, /column O/],
    [{ existing: "other text" }, /column O/],
    [{ existing: `${RECEIPT_A}\nother text` }, /column O/],
    [{ existing: '=""' }, /column O/],
  ] satisfies [Parameters<typeof stubReceipts>[0], RegExp][])("makes no writes when the remote sheet conflicts (%j)", async (options, reason) => {
    const fetchMock = stubReceipts(options);
    await expect(updateReceiptLinks(ACCESS_TOKEN, SHEET_ID, "expense-1", ["photo_A"], []))
      .rejects.toThrow(reason);
    expect(fetchMock.mock.calls.every(([, init]) => !init.method)).toBe(true);
  });

  it("refuses to write after losing the mutation lock", async () => {
    const fetchMock = stubReceipts();
    const check = vi.fn().mockRejectedValue(new Error("Lock lost"));
    await expect(updateReceiptLinks(ACCESS_TOKEN, SHEET_ID, "expense-1", ["photo_A"], [], check))
      .rejects.toThrow("Lock lost");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each(["", "abc/../d", "photo_A\n", "abc?", RECEIPT_A])("rejects invalid file ID %s", async (id) => {
    const fetchMock = stubReceipts();
    await expect(updateReceiptLinks(ACCESS_TOKEN, SHEET_ID, "expense-1", [id], []))
      .rejects.toThrow("Invalid receipt file ID");
    await expect(updateReceiptLinks(ACCESS_TOKEN, SHEET_ID, "expense-1", [], [id]))
      .rejects.toThrow("Invalid receipt file ID");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still reads a grid ending at N without changing it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ values: [["expense-1"]] }))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ error: { message: "Range exceeds grid limits. Max columns: 14" } }),
        { status: 400 },
      ))
      .mockResolvedValueOnce(jsonResponse({ values: [legacyRow] }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(readTransactionById(ACCESS_TOKEN, SHEET_ID, "expense-1"))
      .resolves.toMatchObject({ id: "expense-1" });
    expect(requestAt(fetchMock, 1)[0]).toContain("Transactions!A2:O2");
    expect(requestAt(fetchMock, 2)[0]).toContain("Transactions!A2:N2");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("mock transaction Sheet APIs", () => {
  beforeEach(() => {
    clearMockData();
  });

  afterEach(() => {
    clearMockData();
  });

  it("preserves relations and Sheet provenance across append, update, recent, and focused reads", async () => {
    const initial = transaction({
      place: { provider: "google", placeId: "central-cafe" },
      placeUpdateIntent: "set",
    });
    await ensureMockReimbursementHeader(ACCESS_TOKEN, SHEET_ID);
    await ensureMockPlaceHeaders(ACCESS_TOKEN, SHEET_ID);
    await expect(
      appendMockTransaction(ACCESS_TOKEN, SHEET_ID, initial),
    ).resolves.toBe(2);

    const recent = await getRecentMockTransactions(
      ACCESS_TOKEN,
      SHEET_ID,
      50,
    );
    expect(recent[0]).toMatchObject({
      id: "income-1",
      reimbursesTransactionId: "expense-1",
      sheetId: SHEET_ID,
      sheetRow: 2,
      sheetRowValid: true,
      status: "synced",
      place: { provider: "google", placeId: "central-cafe" },
    });
    expect(recent[0]).not.toHaveProperty("placeUpdateIntent");

    const byId = await readMockTransactionById(
      ACCESS_TOKEN,
      SHEET_ID,
      "income-1",
    );
    expect(byId).toMatchObject({
      id: "income-1",
      reimbursesTransactionId: "expense-1",
      sheetId: SHEET_ID,
      sheetRow: 2,
      sheetRowValid: true,
      place: { provider: "google", placeId: "central-cafe" },
    });
    expect(byId).not.toHaveProperty("placeUpdateIntent");

    const history = await getMockTransactionHistorySnapshot(
      ACCESS_TOKEN,
      SHEET_ID,
    );
    expect(history.records[0]).toMatchObject({
      place: { provider: "google", placeId: "central-cafe" },
    });
    expect(history.records[0]).not.toHaveProperty("placeUpdateIntent");

    expect(
      await readLinkedMockReimbursements(
        ACCESS_TOKEN,
        SHEET_ID,
        "expense-1",
      ),
    ).toEqual([
      {
        id: "income-1",
        type: "income",
        amount: 40,
        currency: "THB",
        reimbursesTransactionId: "expense-1",
        status: "synced",
        sheetRow: 2,
      },
    ]);

    await updateMockRow(
      ACCESS_TOKEN,
      SHEET_ID,
      2,
      transaction({
        amount: 60,
        place: { provider: "google", placeId: "updated-cafe" },
        placeUpdateIntent: "set",
      }),
    );
    const updatedById = await readMockTransactionById(
      ACCESS_TOKEN,
      SHEET_ID,
      "income-1",
    );
    expect(updatedById).toMatchObject({
      amount: 60,
      reimbursesTransactionId: "expense-1",
      sheetId: SHEET_ID,
      place: { provider: "google", placeId: "updated-cafe" },
    });
    expect(updatedById).not.toHaveProperty("placeUpdateIntent");
  });
});
