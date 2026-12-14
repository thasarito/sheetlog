import { describe, expect, it } from "vitest";
import { LEGACY_TRANSACTION_SCOPE_ERROR } from "../../lib/transactionScope";
import {
  buildExpenseNoteHistory,
  matchExpenseNotes,
  mergeNoteSuggestions,
} from "./transactionNoteSuggestions";

const expense = { type: "expense", category: "Food" } as const;
const place = { provider: "google", placeId: "cafe" } as const;

describe("expense note suggestions", () => {
  it("matches normalized note text and keeps the newest spelling and place", () => {
    const history = buildExpenseNoteHistory([
      { ...expense, note: "  Lunch at Café Central  ", place },
      { ...expense, note: "Lunch at CAFE   CENTRAL" },
    ]);
    expect(matchExpenseNotes(history, " c ")).toEqual([]);
    expect(matchExpenseNotes(history, "Food")).toEqual([]);
    expect(matchExpenseNotes(history, "cafe   CE")).toMatchObject([
      { name: "Lunch at Café Central", place },
    ]);
  });

  it("omits empty, deleted, unscoped and non-expense records", () => {
    const history = buildExpenseNoteHistory([
      expense,
      { ...expense, note: "   " },
      { ...expense, note: "Removed", deleteIntent: true },
      { ...expense, note: "Unverified", error: LEGACY_TRANSACTION_SCOPE_ERROR },
      { ...expense, type: "income", note: "Repayment" },
      { ...expense, type: "transfer", note: "Savings" },
    ]);
    expect(history.size).toBe(0);
  });

  it("keeps an older exact match ahead of the most recent partial matches", () => {
    const history = buildExpenseNoteHistory([
      ...Array.from({ length: 6 }, (_, i) => ({ ...expense, note: `Coffee ${i}` })),
      { ...expense, note: "Coffee" },
    ]);
    expect(matchExpenseNotes(history, "coffee").map((note) => note.name)).toEqual([
      "Coffee", "Coffee 0", "Coffee 1", "Coffee 2", "Coffee 3",
    ]);
  });

  it("combines identical places while keeping custom notes and other branches distinct", () => {
    const history = buildExpenseNoteHistory([
      { ...expense, note: "Central Café breakfast", place },
      { ...expense, note: "Central Café", place },
    ]);
    const matches = matchExpenseNotes(history, "central");
    const cafe = { name: "Central Cafe", placeId: "cafe", distanceMeters: 50 };
    const branch = { ...cafe, placeId: "branch", distanceMeters: 120 };
    expect(mergeNoteSuggestions(matches, [cafe, branch])).toMatchObject([
      { kind: "history", note: { name: "Central Café breakfast" }, distanceMeters: undefined },
      { kind: "history", note: { name: "Central Café" }, distanceMeters: 50 },
      { kind: "place", place: branch },
    ]);
    expect(mergeNoteSuggestions([matches[0]], [cafe])).toMatchObject([
      { kind: "history" }, { kind: "place", place: cafe },
    ]);
  });
});
