import { FileText, History, MapPin, X } from "lucide-react";
import type React from "react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  type Coordinates,
  type PlaceSuggestion,
  formatPlaceDistance,
} from "../../lib/googlePlaces";
import type { TransactionRecord } from "../../lib/types";
import { cn } from "../../lib/utils";
import { NearbyPlaceChips } from "./NearbyPlaceChips";
import { createPlaceSessionId } from "./placeSessionId";
import type { ResolvedPlaceSelection } from "./transactionNoteForm";
import {
  buildExpenseNoteHistory,
  type HistoricalNote,
  matchExpenseNotes,
  mergeNoteSuggestions,
} from "./transactionNoteSuggestions";
import { usePlaceAutocomplete } from "./usePlaceAutocomplete";

export type PlaceNoteOptions = {
  enabled: boolean;
  nearbySuggestions: PlaceSuggestion[];
  isNearbyLoading: boolean;
  locationBias?: Coordinates;
  onRequestLocation?: () => void;
};

type TransactionNoteFieldProps = {
  value: string;
  onManualChange: (value: string) => void;
  onClear: () => void;
  onPlaceSelect: (selection: ResolvedPlaceSelection) => void;
  onSubmit: () => void;
  canSubmit: boolean;
  inputRef?: React.Ref<HTMLInputElement>;
  receiptAction?: React.ReactNode;
  history?: {
    records: readonly TransactionRecord[];
    onSelect: (note: HistoricalNote) => void;
  };
  places?: PlaceNoteOptions;
  searchOverlayTarget?: HTMLElement | null;
};

export function TransactionNoteField({
  value,
  onManualChange,
  onClear,
  onPlaceSelect,
  onSubmit,
  canSubmit,
  inputRef,
  receiptAction,
  history,
  places,
  searchOverlayTarget,
}: TransactionNoteFieldProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const searchOverlayRef = useRef<HTMLDivElement>(null);
  const localInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const valueRef = useRef(value);
  const placesEnabled = places?.enabled === true;
  const placesEnabledRef = useRef(placesEnabled);
  const [active, setActive] = useState(false);
  const activeRef = useRef(false);
  const [sessionId, setSessionId] = useState(createPlaceSessionId);
  const sessionIdRef = useRef(sessionId);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const activeOptionRef = useRef<HTMLButtonElement>(null);
  const locationLat = places?.locationBias?.lat;
  const locationLng = places?.locationBias?.lng;
  const previousQueryContextRef = useRef({
    value,
    sessionId,
    locationLat,
    locationLng,
  });
  const generationRef = useRef(0);
  const listboxId = useId();
  const optionId = (index: number) => `${listboxId}-option-${index}`;

  valueRef.current = value;
  placesEnabledRef.current = placesEnabled;
  sessionIdRef.current = sessionId;

  const assignInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      localInputRef.current = node;
      if (typeof inputRef === "function") inputRef(node);
      else if (inputRef) {
        (inputRef as React.MutableRefObject<HTMLInputElement | null>).current =
          node;
      }
    },
    [inputRef],
  );

  const autocomplete = usePlaceAutocomplete({
    value,
    active,
    enabled: placesEnabled,
    sessionId,
    locationBias: places?.locationBias,
  });
  const searchEnabled = placesEnabled || Boolean(history?.records.length);
  const searching = active && value.trim().length >= 2;
  const historyRecords = searching ? history?.records : undefined;
  const notes = useMemo(
    () => historyRecords && buildExpenseNoteHistory(historyRecords),
    [historyRecords],
  );
  const historyMatches = useMemo(
    () => notes ? matchExpenseNotes(notes, value) : [],
    [notes, value],
  );
  const hasHistory = historyMatches.length > 0;
  const options = mergeNoteSuggestions(
    historyMatches,
    placesEnabled ? autocomplete.suggestions : [],
  );
  // History and Places can arrive independently. Keep the highlighted result
  // stable if new matches are inserted ahead of it.
  const activeIndex = options.findIndex((option) => option.key === activeKey);
  const activeOption = options[activeIndex];

  const focusInput = useCallback(() => {
    requestAnimationFrame(() => {
      if (mountedRef.current) localInputRef.current?.focus();
    });
  }, []);

  const blurInput = useCallback(() => {
    localInputRef.current?.blur();
  }, []);

  const retireLifecycle = useCallback((force = false) => {
    if (!force && !activeRef.current) return;
    activeRef.current = false;
    generationRef.current += 1;
    setActive(false);
    setActiveKey(null);
    setSessionId(createPlaceSessionId());
  }, []);

  const containsFieldUi = useCallback((target: Node | null) => {
    if (!target) return false;
    return Boolean(
      rootRef.current?.contains(target) ||
        searchOverlayRef.current?.contains(target),
    );
  }, []);

  const dismissSearch = useCallback(() => {
    retireLifecycle(true);
    blurInput();
  }, [blurInput, retireLifecycle]);

  const handleManualChange = (nextValue: string) => {
    generationRef.current += 1;
    setActiveKey(null);
    if (!nextValue.trim()) {
      onManualChange(nextValue);
      retireLifecycle(true);
      return;
    }
    if (
      !activeRef.current ||
      autocomplete.sessionError ||
      autocomplete.isSelecting
    ) {
      setSessionId(createPlaceSessionId());
    }
    activeRef.current = true;
    setActive(true);
    onManualChange(nextValue);
  };

  const selectOption = async (
    option: (typeof options)[number],
    dismissKeyboard = false,
  ) => {
    if (option.kind === "history") {
      history?.onSelect(option.note);
    } else {
      const generation = generationRef.current;
      let selection: ResolvedPlaceSelection;
      try {
        selection = await autocomplete.selectSuggestion(option.place);
      } catch {
        // The generic selection error remains available in the open popup.
        return;
      }
      if (
        !mountedRef.current ||
        generationRef.current !== generation ||
        sessionIdRef.current !== sessionId ||
        valueRef.current !== value ||
        !placesEnabledRef.current
      ) {
        return;
      }
      onPlaceSelect(selection);
    }
    retireLifecycle(true);
    if (dismissKeyboard) blurInput();
    else focusInput();
  };

  const handleNearbySelect = (suggestion: PlaceSuggestion) => {
    onPlaceSelect({
      displayName: suggestion.name,
      placeId: suggestion.placeId,
    });
    retireLifecycle(true);
    blurInput();
  };

  const handleClear = () => {
    onClear();
    retireLifecycle(true);
    focusInput();
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const previousQueryContext = previousQueryContextRef.current;
    if (
      previousQueryContext.value !== value ||
      previousQueryContext.sessionId !== sessionId ||
      previousQueryContext.locationLat !== locationLat ||
      previousQueryContext.locationLng !== locationLng
    ) {
      previousQueryContextRef.current = {
        value,
        sessionId,
        locationLat,
        locationLng,
      };
      setActiveKey(null);
    }
  }, [value, sessionId, locationLat, locationLng]);

  useEffect(() => {
    if (activeIndex < 0) setActiveKey(null);
    else activeOptionRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  useEffect(() => {
    if (!searchEnabled && activeRef.current) retireLifecycle();
  }, [searchEnabled, retireLifecycle]);

  useEffect(() => {
    if (!active) return;
    const handleOutsidePointer = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !containsFieldUi(target)) {
        retireLifecycle();
      }
    };
    document.addEventListener("pointerdown", handleOutsidePointer, true);
    return () =>
      document.removeEventListener("pointerdown", handleOutsidePointer, true);
  }, [active, containsFieldUi, retireLifecycle]);

  const showPlaces = placesEnabled && (
    autocomplete.isLoading ||
    autocomplete.isError ||
    Boolean(autocomplete.selectionError) ||
    autocomplete.hasSearched
  );
  const popupOpen = searching && (hasHistory || showPlaces);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (popupOpen && event.key === "Enter") {
      event.preventDefault();
      if (activeOption && (activeOption.kind === "history" || !autocomplete.isSelecting)) {
        void selectOption(activeOption);
      }
      return;
    }
    if (popupOpen && event.key === "Escape") {
      event.preventDefault();
      retireLifecycle();
      return;
    }
    if (popupOpen && event.key === "ArrowDown") {
      event.preventDefault();
      const next = Math.min(activeIndex + 1, options.length - 1);
      setActiveKey(options[next]?.key ?? null);
      return;
    }
    if (popupOpen && event.key === "ArrowUp") {
      event.preventDefault();
      const next = activeIndex < 0 ? options.length - 1 : Math.max(activeIndex - 1, 0);
      setActiveKey(options[next]?.key ?? null);
      return;
    }
    if (!popupOpen && event.key === "Enter" && canSubmit) onSubmit();
  };

  const searchLabel = hasHistory ? "note search" : "place search";
  let placeStatus = "";
  if (placesEnabled && autocomplete.isLoading) placeStatus = "Searching places";
  else if (placesEnabled && autocomplete.isError) {
    placeStatus = "Couldn’t search places";
  } else if (placesEnabled && autocomplete.selectionError) {
    placeStatus = "Couldn’t select that place";
  } else if (placesEnabled && options.length === 0) {
    placeStatus = "No places found";
  }
  const resultCount = hasHistory
    ? `${options.length} suggestion${options.length === 1 ? "" : "s"} found`
    : `${options.length} places found`;
  const liveStatus = hasHistory && placeStatus
    ? `${resultCount}. ${placeStatus}`
    : placeStatus || resultCount;

  const renderedOptions = options.map((option, index) => {
    const fromHistory = option.kind === "history";
    const Icon = fromHistory ? History : MapPin;
    const name = fromHistory ? option.note.name : option.place.name;
    const secondaryText = fromHistory
      ? `History · ${option.note.category}`
      : option.place.secondaryText;
    const distanceLabel = formatPlaceDistance(option.distanceMeters);
    return (
      <button
        key={option.key}
        ref={index === activeIndex ? activeOptionRef : undefined}
        id={optionId(index)}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={index === activeIndex}
        className={cn(
          "pointer-events-auto flex min-h-14 w-full items-center gap-3 border-b border-border/15 px-2 py-2.5 text-left text-sm first:border-t first:border-border/15",
          index === activeIndex && "bg-muted text-foreground",
        )}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => void selectOption(option, true)}
      >
        <span className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-border/30 bg-foreground/[0.03] text-muted-foreground">
          <Icon className="h-4 w-4" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-foreground">
            {name}
          </span>
          {secondaryText ? (
            <span className="block truncate text-xs text-muted-foreground">
              {secondaryText}
            </span>
          ) : null}
        </span>
        {distanceLabel !== null ? (
          <span
            className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground"
            title="Straight-line distance"
          >
            {distanceLabel}<span className="sr-only"> away, straight-line distance</span>
          </span>
        ) : null}
      </button>
    );
  });

  const renderedPopupState = (
    <>
      {placesEnabled && autocomplete.selectionError ? (
        <p className="pointer-events-auto min-h-11 px-2 py-2 text-sm text-muted-foreground">
          Couldn’t select that place. Choose it again or edit the note.
        </p>
      ) : null}
      {renderedOptions}
      {placeStatus && !autocomplete.selectionError ? (
        <p className="pointer-events-auto flex min-h-14 items-center px-2 py-3 text-sm text-muted-foreground">
          {placeStatus}{autocomplete.isLoading ? "…" : "."}
        </p>
      ) : null}
    </>
  );

  const backdropVeil =
    popupOpen && searchOverlayTarget
      ? createPortal(
          <div
            ref={searchOverlayRef}
            data-testid="place-search-backdrop-veil"
            className="pointer-events-auto absolute inset-0 flex min-h-0 flex-col overflow-hidden bg-background/80 px-4 pt-2 backdrop-blur-md"
          >
            <button
              type="button"
              tabIndex={-1}
              aria-label={`Dismiss ${searchLabel}`}
              className="absolute inset-0 border-0 bg-transparent"
              onPointerDown={(event) => event.preventDefault()}
              onClick={dismissSearch}
            />
            <section
              aria-label={hasHistory ? "Note search results" : "Place search results"}
              className="pointer-events-none relative z-10 flex min-h-0 flex-1 flex-col"
            >
              <div className="pointer-events-auto flex min-h-11 shrink-0 items-center justify-between gap-3 border-b border-border/10 px-1">
                <div className="flex min-w-0 items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                  <span>{hasHistory ? "Suggestions" : "Places"}</span>
                  <span className="flex min-w-5 items-center justify-center rounded-full border border-primary/25 px-1.5 py-0.5 text-[9px] tracking-normal text-primary">
                    {options.length}
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={`Cancel ${searchLabel}`}
                  className="min-h-11 rounded-full px-2 text-xs font-medium text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={dismissSearch}
                >
                  Cancel
                </button>
              </div>
              <div
                id={listboxId}
                role="listbox"
                data-vaul-no-drag
                className="pointer-events-auto min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2 [touch-action:pan-y] [-webkit-overflow-scrolling:touch] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                {renderedPopupState}
              </div>
            </section>
          </div>,
          searchOverlayTarget,
        )
      : null;

  return (
    <>
      <div ref={rootRef} className="relative mt-4">
        <div
          className={cn(
            "relative flex items-center gap-3 border-b pb-2 transition-colors",
            popupOpen
              ? "border-primary/60"
              : "border-border/10 focus-within:border-primary/50",
          )}
        >
          <FileText
            className="h-4 w-4 text-muted-foreground/50"
            aria-hidden="true"
          />
          <input
            ref={assignInputRef}
            type="text"
            aria-label="Transaction note"
            {...(searchEnabled
              ? {
                  role: "combobox",
                  "aria-autocomplete": "list",
                  "aria-expanded": popupOpen,
                  "aria-controls": popupOpen ? listboxId : undefined,
                  "aria-activedescendant": activeOption
                    ? optionId(activeIndex)
                    : undefined,
                }
              : {})}
            className={cn(
              "min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground/50 focus:outline-none",
              receiptAction ? (value ? "pr-33" : "pr-22") : "pr-10",
            )}
            placeholder="Add a note..."
            value={value}
            autoComplete="off"
            onChange={(event) => handleManualChange(event.target.value)}
            onKeyDown={handleKeyDown}
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (!(next instanceof Node) || !containsFieldUi(next)) {
                retireLifecycle();
              }
            }}
          />
          {value ? (
            <button
              type="button"
              aria-label="Clear note"
              className={cn(
                "absolute top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                receiptAction ? "right-22" : "right-0",
              )}
              onClick={handleClear}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
          {receiptAction && (
            <div className="absolute right-0 top-1/2 flex -translate-y-1/2">{receiptAction}</div>
          )}
          {popupOpen && !searchOverlayTarget ? (
            <div
              id={listboxId}
              role="listbox"
              className="absolute left-0 right-0 top-full z-50 mt-1 max-h-56 overflow-y-auto rounded-xl border border-border bg-surface"
            >
              {renderedPopupState}
            </div>
          ) : null}
        </div>
        <span className="sr-only" aria-live="polite" aria-atomic="true">
          {popupOpen ? liveStatus : ""}
        </span>
        <div data-testid="nearby-place-slot" className="min-h-[42px]">
          {placesEnabled && value.trim() === "" ? (
            <NearbyPlaceChips
              suggestions={places?.nearbySuggestions ?? []}
              isLoading={places?.isNearbyLoading ?? false}
              onPointerDown={(event) => event.preventDefault()}
              onSelect={handleNearbySelect}
              onRequestLocation={places?.onRequestLocation}
            />
          ) : null}
        </div>
      </div>
      {backdropVeil}
    </>
  );
}
