import type { PlaceSuggestion } from "../../lib/googlePlaces";
import { normalizeTransactionSearchText } from "../../lib/transactionHistory";
import { LEGACY_TRANSACTION_SCOPE_ERROR } from "../../lib/transactionScope";
import type { TransactionRecord } from "../../lib/types";

const MAX_HISTORY_SUGGESTIONS = 5;

type NoteRecord = Pick<
  TransactionRecord,
  "type" | "note" | "category" | "place" | "deleteIntent" | "error"
>;

export type HistoricalNote = {
  name: string;
  searchText: string;
  category: string;
  place?: TransactionRecord["place"];
};

// Reconciled history is newest first. Keep the spelling and place from the
// latest use of each note, and normalize only once per history update.
export function buildExpenseNoteHistory(records: readonly NoteRecord[]) {
  const notes = new Map<string, HistoricalNote>();
  for (const record of records) {
    if (
      record.type !== "expense" ||
      record.deleteIntent ||
      record.error === LEGACY_TRANSACTION_SCOPE_ERROR
    ) continue;

    const name = record.note?.trim();
    if (!name) continue;
    const searchText = normalizeTransactionSearchText(name);
    if (!searchText || notes.has(searchText)) continue;
    notes.set(searchText, {
      name,
      searchText,
      category: record.category,
      place: record.place,
    });
  }
  return notes;
}

export function matchExpenseNotes(
  notes: ReadonlyMap<string, HistoricalNote>,
  value: string,
) {
  const query = normalizeTransactionSearchText(value);
  if (query.length < 2) return [];
  const exact = notes.get(query);
  const matches = exact ? [exact] : [];
  for (const note of notes.values()) {
    if (note === exact || !note.searchText.includes(query)) continue;
    matches.push(note);
    if (matches.length === MAX_HISTORY_SUGGESTIONS) break;
  }
  return matches;
}

export function mergeNoteSuggestions(
  matches: readonly HistoricalNote[],
  places: readonly PlaceSuggestion[],
) {
  const remaining = new Map(places.map((place) => [place.placeId, place]));
  const history = matches.map((note) => {
    // A user can edit a place's note while keeping its ID. The original
    // place is still a distinct choice unless both the ID and name match.
    const place = note.place && remaining.get(note.place.placeId);
    const sameName = place && normalizeTransactionSearchText(place.name) === note.searchText;
    if (sameName) remaining.delete(place.placeId);
    return {
      key: `history:${note.searchText}`,
      kind: "history" as const,
      note,
      distanceMeters: sameName ? place.distanceMeters : undefined,
    };
  });
  return [
    ...history,
    ...Array.from(remaining.values(), (place) => ({
      key: `place:${place.placeId}`,
      kind: "place" as const,
      place,
      distanceMeters: place.distanceMeters,
    })),
  ];
}
