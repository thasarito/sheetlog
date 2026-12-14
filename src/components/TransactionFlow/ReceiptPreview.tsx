import { Dialog, DialogPanel, DialogTitle } from "@headlessui/react";
import { useQuery } from "@tanstack/react-query";
import { FileText, Image as ImageIcon, X } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { ReceiptContext } from "../../app/providers/transactions/ReceiptContext";
import { downloadReceipt } from "../../lib/receiptDrive";
import type { ReceiptItem } from "../../lib/receipts";

function useBlobUrl(blob?: Blob) {
  const [source, setSource] = useState<{ blob: Blob; url: string }>();
  useEffect(() => {
    if (!blob) {
      setSource(undefined);
      return;
    }
    const url = URL.createObjectURL(blob);
    setSource({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return source?.blob === blob ? source?.url : undefined;
}

export function useReceiptFile(item?: ReceiptItem, download = true) {
  const context = useContext(ReceiptContext);
  const token = context?.token;
  const driveId = item?.driveId;
  const remote = useQuery({
    queryKey: ["receipts", "file", context?.userId, context?.sheetId, driveId],
    enabled: Boolean(download && !item?.blob && token && driveId),
    queryFn: ({ signal }) => {
      if (!token || !driveId) throw new Error("Receipt is offline.");
      return downloadReceipt(token, driveId, signal);
    },
    retry: false,
    staleTime: 60_000,
    gcTime: 60_000,
  });
  return {
    data: item?.blob ?? remote.data,
    isLoading: !item?.blob && remote.isLoading,
    isError: !item?.blob && remote.isError,
  };
}

export function ReceiptPreview({ item, history = false }: { item: ReceiptItem; history?: boolean }) {
  // History uses local thumbnails and recent previews. Scrolling through a
  // second device's history should never download every original receipt.
  const mimeType = item.mimeType;
  const file = useReceiptFile(item, !history && !item.thumbnail && mimeType === "image/jpeg");
  const url = useBlobUrl(item.thumbnail ?? (file.data?.type === "image/jpeg" ? file.data : undefined));
  const Icon = mimeType === "image/jpeg" || url ? ImageIcon : FileText;
  return (
    <span className="grid size-full place-items-center overflow-hidden">
      {url ? <img src={url} alt="" className="size-full object-cover" /> :
        <Icon aria-hidden="true" className="size-4 text-muted-foreground" />}
    </span>
  );
}

export function ReceiptViewer({ item, onClose }: { item: ReceiptItem; onClose: () => void }) {
  const file = useReceiptFile(item);
  const url = useBlobUrl(file.data);
  const isPdf = file.data?.type === "application/pdf";
  const downloadName = /\.(pdf|jpe?g)$/i.test(item.name)
    ? item.name : `${item.name}.${isPdf ? "pdf" : "jpg"}`;
  return (
    <Dialog open onClose={onClose} className="relative z-[100]">
      <div className="fixed inset-0 grid place-items-center bg-black/80">
        <DialogPanel className="flex h-dvh w-full max-w-3xl flex-col bg-background px-4 pb-safe-offset-4 pt-safe-offset-2">
          <div className="flex min-h-14 items-center justify-between gap-3">
            <DialogTitle className="truncate text-sm font-semibold">{item.name}</DialogTitle>
            <button type="button" aria-label="Close receipt" onClick={onClose}
              className="grid size-11 shrink-0 place-items-center rounded-full active:bg-muted">
              <X className="size-5" />
            </button>
          </div>
          {url ? (
            <>
              {isPdf ? (
                <iframe title="PDF receipt" src={url} className="min-h-0 w-full flex-1" />
              ) : (
                <img src={url} alt="Receipt" className="min-h-0 flex-1 object-contain" />
              )}
              <a href={url} download={downloadName} className="py-4 text-center text-sm font-semibold text-primary">
                Download {isPdf ? "PDF" : "photo"}
              </a>
            </>
          ) : file.isLoading || file.data ? <output>Loading receipt…</output> : (
            <p role="alert" className="py-4 text-sm">Couldn’t open this receipt. Check your connection and Drive access.</p>
          )}
        </DialogPanel>
      </div>
    </Dialog>
  );
}
