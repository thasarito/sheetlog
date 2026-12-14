import { useEffect, useRef, useState } from "react";
import type { ReceiptItem } from "../../lib/receipts";
import { useReceiptFile } from "./ReceiptPreview";
import { type CropInsets, fullPhoto, preparePhoto } from "./receiptMedia";

const corners = [
  ["left", "top"],
  ["right", "top"],
  ["left", "bottom"],
  ["right", "bottom"],
] as const;

type ReceiptCropProps = {
  item: ReceiptItem;
  onApply: (item: ReceiptItem) => void;
  onCancel: () => void;
};

export function ReceiptCrop({ item, onApply, onCancel }: ReceiptCropProps) {
  const file = useReceiptFile(item);
  const [url, setUrl] = useState("");
  const [crop, setCrop] = useState(fullPhoto);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const photo = file.data?.type.startsWith("image/") ? file.data : undefined;
  const activePhoto = useRef<Blob>();
  const drag = useRef<{ x: number; y: number; crop: CropInsets } | null>(null);

  useEffect(() => {
    if (!photo) return;
    const src = URL.createObjectURL(photo);
    activePhoto.current = photo;
    setUrl(src);
    return () => {
      activePhoto.current = undefined;
      URL.revokeObjectURL(src);
    };
  }, [photo]);

  const apply = async () => {
    if (!photo || saving) return;
    setSaving(true);
    try {
      const result = await preparePhoto(photo, item.name, crop);
      if (activePhoto.current === photo) onApply(result);
    } catch {
      setFailed(true);
      setSaving(false);
    }
  };

  const inset = `${crop.top}% ${crop.right}% ${crop.bottom}% ${crop.left}%`;
  const unavailable = file.isError || failed || (!photo && !file.isLoading);

  return (
    <div className="space-y-4">
      {unavailable ? (
        <p role="alert" className="text-sm text-muted-foreground">
          {file.data?.type === "application/pdf"
            ? "Only photos can be cropped."
            : "Couldn’t open this photo. Check your connection and try again."}
        </p>
      ) : !url ? (
        <output>Loading photo…</output>
      ) : (
        <>
          <div className="flex justify-center p-6">
            <div className="relative min-w-0 select-none bg-black">
              <img
                alt="Receipt to crop"
                src={url}
                onError={() => setFailed(true)}
                draggable={false}
                className="block max-h-[48dvh] max-w-full opacity-40"
              />
              <img
                alt=""
                src={url}
                draggable={false}
                style={{ clipPath: `inset(${inset})` }}
                className="absolute inset-0 h-full w-full"
              />
              <div style={{ inset }} className="absolute border-2 border-white" />
              {corners.map(([x, y]) => {
                const dx = x === "left" ? 1 : -1;
                const dy = y === "top" ? 1 : -1;
                const move = (start: CropInsets, horizontal: number, vertical: number) => {
                  const maxX = 90 - start[x === "left" ? "right" : "left"];
                  const maxY = 90 - start[y === "top" ? "bottom" : "top"];
                  setCrop({
                    ...start,
                    [x]: Math.max(0, Math.min(maxX, start[x] + dx * horizontal)),
                    [y]: Math.max(0, Math.min(maxY, start[y] + dy * vertical)),
                  });
                };
                return (
                  <button
                    key={x + y}
                    type="button"
                    aria-label={`${y} ${x} crop corner, ${crop[y]}% from ${y}, ${crop[x]}% from ${x}`}
                    disabled={saving}
                    className="absolute grid size-11 touch-none place-items-center rounded-full focus-visible:outline-2 focus-visible:outline-primary"
                    style={{ [x]: `${crop[x]}%`, [y]: `${crop[y]}%`, transform: `translate(${-dx * 50}%, ${-dy * 50}%)` }}
                    onPointerDown={(event) => {
                      event.currentTarget.setPointerCapture(event.pointerId);
                      drag.current = { x: event.clientX, y: event.clientY, crop };
                    }}
                    onPointerMove={(event) => {
                      const start = drag.current;
                      if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                      const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
                      if (!bounds?.width || !bounds.height) return;
                      move(start.crop,
                        Math.round(100 * (event.clientX - start.x) / bounds.width),
                        Math.round(100 * (event.clientY - start.y) / bounds.height),
                      );
                    }}
                    onLostPointerCapture={() => { drag.current = null; }}
                    onKeyDown={(event) => {
                      const horizontal = +(event.key === "ArrowRight") - +(event.key === "ArrowLeft");
                      const vertical = +(event.key === "ArrowDown") - +(event.key === "ArrowUp");
                      if (!horizontal && !vertical) return;
                      event.preventDefault();
                      move(crop, horizontal, vertical);
                    }}
                  >
                    <span className="size-4 rounded-full border-2 border-white bg-primary" />
                  </button>
                );
              })}
            </div>
          </div>
          <p className="text-center text-xs text-muted-foreground">
            Drag the corners or use the arrow keys to frame the receipt.
          </p>
        </>
      )}
      <div className="grid grid-cols-2 gap-3">
        <button type="button" className="min-h-11 rounded-2xl border border-border text-sm font-medium" disabled={saving} onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          disabled={!url || unavailable || saving || !Object.values(crop).some(Boolean)}
          className="min-h-11 rounded-2xl bg-primary text-sm font-semibold text-primary-foreground disabled:opacity-50"
          onClick={() => void apply()}
        >
          {saving ? "Cropping…" : "Apply crop"}
        </button>
      </div>
    </div>
  );
}
