import { MAX_RECEIPT_BYTES } from "../../lib/receiptDrive";
import type { ReceiptItem } from "../../lib/receipts";

const MAX_PHOTO_BYTES = 25_000_000;
const MAX_EDGE = 2048;
const THUMBNAIL_EDGE = 160;

// Percentages of the oriented source image, measured inward from each edge.
export type CropInsets = Record<"top" | "right" | "bottom" | "left", number>;

export const fullPhoto: CropInsets = { top: 0, right: 0, bottom: 0, left: 0 };

function encodeJpeg(canvas: HTMLCanvasElement, quality: number) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => blob?.size ? resolve(blob) : reject(new Error("Image encoding failed")),
      "image/jpeg",
      quality,
    );
  });
}

// Rasterizing into a fresh canvas also removes the original photo's EXIF/GPS data.
export async function preparePhoto(
  source: Blob,
  name: string,
  crop = fullPhoto,
): Promise<ReceiptItem> {
  const url = URL.createObjectURL(source);
  const canvas = document.createElement("canvas");
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const x = Math.round(image.naturalWidth * crop.left / 100);
    const y = Math.round(image.naturalHeight * crop.top / 100);
    const width = image.naturalWidth - x - Math.round(image.naturalWidth * crop.right / 100);
    const height = image.naturalHeight - y - Math.round(image.naturalHeight * crop.bottom / 100);
    if (width < 1 || height < 1) throw new Error("Empty image");

    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image processing unavailable");
    const draw = (maxEdge: number) => {
      const scale = Math.min(1, maxEdge / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      context.fillStyle = "white";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, x, y, width, height, 0, 0, canvas.width, canvas.height);
    };

    draw(MAX_EDGE);
    let blob = await encodeJpeg(canvas, 0.86);
    if (blob.size > 500_000) blob = await encodeJpeg(canvas, 0.72);
    if (blob.size > MAX_RECEIPT_BYTES) throw new Error("Image too large");
    draw(THUMBNAIL_EDGE);
    return {
      id: crypto.randomUUID(),
      name: `${name.replace(/\.[^.]+$/, "") || "Receipt"}.jpg`,
      mimeType: "image/jpeg",
      blob,
      thumbnail: await encodeJpeg(canvas, 0.75),
    };
  } catch {
    throw new Error("Couldn’t process this photo. Try a smaller JPEG or PNG.");
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}

export async function prepareReceipt(file: File): Promise<ReceiptItem> {
  if (!file.size) throw new Error("This file is empty.");
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
    if (file.size > MAX_RECEIPT_BYTES) {
      throw new Error(`Choose a PDF up to ${MAX_RECEIPT_BYTES / 1_000_000} MB.`);
    }
    if (await file.slice(0, 5).text() !== "%PDF-") {
      throw new Error("This file isn’t a valid PDF.");
    }
    return {
      id: crypto.randomUUID(),
      name: file.name,
      mimeType: "application/pdf",
      blob: file.slice(0, file.size, "application/pdf"),
    };
  }
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") {
    throw new Error("Choose a photo or PDF.");
  }
  if (file.size > MAX_PHOTO_BYTES) {
    throw new Error(`Choose a photo up to ${MAX_PHOTO_BYTES / 1_000_000} MB.`);
  }
  return preparePhoto(file, file.name);
}
