import { Dialog, DialogBackdrop, DialogPanel, DialogTitle } from "@headlessui/react";
import { AlertCircle, Camera, Crop, FileText, Image as ImageIcon, Paperclip, Replace, Trash2 } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { MAX_RECEIPTS, MAX_RECEIPT_BYTES } from "../../lib/receiptDrive";
import type { ReceiptItem } from "../../lib/receipts";
import { ReceiptCrop } from "./ReceiptCrop";
import { ReceiptPreview, ReceiptViewer } from "./ReceiptPreview";
import { prepareReceipt } from "./receiptMedia";

export type RenderReceiptActions = (paperclip: ReactNode, camera: ReactNode) => ReactNode;

type ReceiptPickerProps = {
  renderActions?: RenderReceiptActions;
  value: ReceiptItem[];
  onChange: (items: ReceiptItem[]) => void;
  disabled?: boolean;
  onRetry?: () => void;
  syncError?: string;
};

const statusText = {
  error: "Sync failed",
  local: "On this device",
  pending: "Waiting to upload",
  synced: "In Google Drive",
  uploaded: "Waiting to link",
};

const cameraSource = { label: "Take photo", icon: Camera, accept: "image/*", camera: true };
const sources = [
  cameraSource,
  { label: "Photos", icon: ImageIcon, accept: "image/*", camera: false },
  { label: "PDF", icon: FileText, accept: "application/pdf,.pdf", camera: false },
];

function ReceiptSource({
  source: { label, icon: Icon, accept, camera },
  replacing = false,
  shortcut = false,
  disabled,
  onFiles,
}: {
  source: typeof sources[number];
  replacing?: boolean;
  shortcut?: boolean;
  disabled?: boolean;
  onFiles: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        aria-label={shortcut ? "Take receipt photo" : undefined}
        disabled={disabled}
        className={shortcut
          ? "grid size-11 shrink-0 place-items-center rounded-2xl border border-primary/40 bg-primary/10 active:bg-primary/20 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
          : "flex min-h-18 flex-col items-center justify-center gap-2 rounded-2xl border border-border bg-surface text-xs font-medium text-foreground active:bg-muted disabled:opacity-50"}
        onClick={() => input.current?.click()}
      >
        <Icon aria-hidden="true" className="size-5 text-primary" />
        {!shortcut && label}
      </button>
      <input
        ref={input}
        hidden
        type="file"
        aria-label={shortcut ? "Quick camera file" : `${label} file`}
        disabled={disabled}
        accept={accept}
        capture={camera ? "environment" : undefined}
        multiple={!camera && !replacing}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length) onFiles(files);
        }}
      />
    </>
  );
}

export function ReceiptPicker({
  value, disabled, syncError, renderActions, ...props
}: ReceiptPickerProps) {
  const [panel, setPanel] = useState<{ photo?: File }>();
  const count = value.length;
  const failedItem = value.find((item) => item.status === "error");
  const issue = syncError || (failedItem && (failedItem.error || "Receipt sync failed."));
  const label = count ? `Manage receipts, ${count} attached` : "Attach receipt";
  const paperclip = (
    <button
      type="button"
      aria-label={issue ? `${label}, receipt sync failed` : label}
      aria-haspopup="dialog"
      disabled={disabled}
      onClick={() => setPanel({})}
      className="relative grid size-11 shrink-0 place-items-center rounded-full text-muted-foreground active:bg-muted disabled:opacity-50"
    >
      <Paperclip aria-hidden="true" className="size-5" />
      {issue && <AlertCircle aria-hidden="true" className="absolute bottom-1 right-0 size-4 rounded-full bg-background text-destructive" />}
      {count > 0 && (
        <span className="absolute right-0 top-0 min-w-4 rounded-full bg-primary px-1 text-[10px] font-bold leading-4 text-primary-foreground">
          {count}
        </span>
      )}
    </button>
  );
  const camera = (
    <ReceiptSource
      shortcut
      source={cameraSource}
      disabled={disabled || count >= MAX_RECEIPTS}
      onFiles={([photo]) => setPanel({ photo })}
    />
  );
  return (
    <>
      {renderActions ? renderActions(paperclip, camera) : <>{paperclip}{camera}</>}
      {panel && !disabled && (
        <ReceiptPanel {...props} value={value} syncError={issue}
          initialPhoto={panel.photo} onClose={() => setPanel(undefined)} />
      )}
    </>
  );
}

function ReceiptPanel({
  value, onChange, onRetry, onClose, syncError, initialPhoto,
}: ReceiptPickerProps & { onClose: () => void; initialPhoto?: File }) {
  const [replace, setReplace] = useState<ReceiptItem>();
  const [crop, setCrop] = useState<ReceiptItem>();
  const [preview, setPreview] = useState<ReceiptItem>();
  const [busy, setBusy] = useState(false);
  const [unlinked, setUnlinked] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const changeItem = useCallback((old: ReceiptItem, next?: ReceiptItem) => {
    if (!mounted.current) return;
    if (old.driveId) setUnlinked(true);
    setError("");
    onChange(next
      ? value.map((item) => item.id === old.id ? next : item)
      : value.filter((item) => item.id !== old.id));
  }, [value, onChange]);

  const importFiles = useCallback(async (files: File[]) => {
    const capacity = replace ? 1 : MAX_RECEIPTS - value.length;
    if (files.length > capacity) {
      setError(`Choose up to ${capacity} more ${capacity === 1 ? "file" : "files"}.`);
      return;
    }

    setError("");
    setBusy(true);
    const added: ReceiptItem[] = [];
    // Decode one image at a time to keep peak memory down on phones.
    for (const file of files) {
      try {
        added.push(await prepareReceipt(file));
      } catch (cause) {
        setError(`${file.name} — ${cause instanceof Error ? cause.message : "Couldn’t open file."}`);
      }
      if (!mounted.current) return;
    }
    setBusy(false);
    if (replace && added.length) {
      changeItem(replace, added[0]);
      setReplace(undefined);
    } else if (added.length) {
      onChange([...value, ...added]);
    }
  }, [value, onChange, replace, changeItem]);

  // Only mount the panel after capture, so cancelling the native camera leaves
  // the transaction untouched. Consume the file once, including in Strict Mode.
  const pendingPhoto = useRef(initialPhoto);
  useEffect(() => {
    const photo = pendingPhoto.current;
    if (!photo) return;
    pendingPhoto.current = undefined;
    void importFiles([photo]);
  }, [importFiles]);

  const dismiss = () => {
    if (busy) return;
    if (crop) setCrop(undefined);
    else if (replace) {
      setError("");
      setReplace(undefined);
    } else onClose();
  };
  const title = crop ? "Crop photo" : replace ? "Replace receipt" : "Receipts";
  const full = !replace && value.length >= MAX_RECEIPTS;
  const action = "grid size-11 shrink-0 place-items-center rounded-full active:bg-muted";
  return (
    <Dialog open onClose={dismiss} className="relative z-[90]">
      <DialogBackdrop className="fixed inset-0 bg-overlay/55 backdrop-blur-[2px]" />
      <div className="fixed inset-0 flex items-end justify-center sm:items-center sm:p-4">
        <DialogPanel className="flex max-h-[90dvh] w-full max-w-md flex-col rounded-t-3xl border border-border bg-card px-4 pb-[max(1rem,env(safe-area-inset-bottom))] text-foreground sm:rounded-3xl">
          <div className="flex min-h-16 shrink-0 items-center justify-between gap-2">
            <DialogTitle className="text-lg font-semibold">{title}</DialogTitle>
            {!crop && (
              <button type="button" className="min-h-11 px-2 text-sm font-semibold text-primary" disabled={busy} onClick={dismiss}>
                {replace ? "Cancel" : "Done"}
              </button>
            )}
          </div>
          <div className="min-h-0 overflow-y-auto overscroll-contain">
            {crop ? (
              <ReceiptCrop
                item={crop}
                onCancel={dismiss}
                onApply={(next) => {
                  changeItem(crop, next);
                  setCrop(undefined);
                }}
              />
            ) : (
              <fieldset className="min-w-0 space-y-3" disabled={busy}>
                {replace && <p className="truncate text-sm text-muted-foreground">{replace.name}</p>}
                {!full && (
                  <div className="grid grid-cols-3 gap-2">
                    {sources.map((source) => (
                      <ReceiptSource
                        key={source.label}
                        source={source}
                        replacing={!!replace}
                        onFiles={(files) => void importFiles(files)}
                      />
                    ))}
                  </div>
                )}
                <p className="text-xs text-muted-foreground">
                  {full ? "Receipt limit reached. Remove a file to add another." :
                    `Up to ${MAX_RECEIPTS} receipts per transaction. PDFs up to ${MAX_RECEIPT_BYTES / 1_000_000} MB each.`}
                </p>
                {busy && <output className="text-sm">Preparing receipts…</output>}
                {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
                {!replace && unlinked && (
                  <p className="text-xs text-muted-foreground">
                    Saving removes the link. The original file stays in Google Drive.
                  </p>
                )}
                {!replace && syncError && (
                  <div className="space-y-2">
                    <p role="alert" className="break-words text-sm text-destructive">{syncError}</p>
                    {onRetry && (
                      <button type="button" onClick={onRetry} className="min-h-11 w-full rounded-2xl border border-border text-sm font-semibold">
                        Retry receipt sync
                      </button>
                    )}
                  </div>
                )}
                {!replace && value.length > 0 && (
                  <ul className="divide-y divide-border/50">
                    {value.map((item) => (
                      <li key={item.id} className="flex items-center py-2">
                        <button
                          type="button"
                          aria-label={`View ${item.name}`}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          onClick={() => setPreview(item)}
                        >
                          <span className="grid size-12 shrink-0 place-items-center overflow-hidden rounded-xl bg-muted">
                            <ReceiptPreview item={item} />
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-medium">{item.name}</span>
                            <span className={item.status === "error" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                              {item.status ? statusText[item.status] : "Ready to save"}
                            </span>
                          </span>
                        </button>
                        {item.mimeType === "image/jpeg" && (
                          <button type="button" aria-label={`Crop ${item.name}`} className={action} onClick={() => setCrop(item)}>
                            <Crop aria-hidden="true" className="size-4" />
                          </button>
                        )}
                        <button type="button" aria-label={`Replace ${item.name}`} className={action} onClick={() => { setError(""); setReplace(item); }}>
                          <Replace aria-hidden="true" className="size-4" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Remove ${item.name}`}
                          className={action}
                          onClick={() => changeItem(item)}
                        >
                          <Trash2 aria-hidden="true" className="size-4 text-destructive" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </fieldset>
            )}
          </div>
          {preview && <ReceiptViewer item={preview} onClose={() => setPreview(undefined)} />}
        </DialogPanel>
      </div>
    </Dialog>
  );
}
