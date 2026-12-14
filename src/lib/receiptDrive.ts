import { GoogleApiError } from "./google";
import { isReceiptDriveId } from "./receiptLinks";
import type { ReceiptItem } from "./receipts";

export const MAX_RECEIPTS = 10;
// Drive recommends a maximum of 5 MB for multipart uploads.
export const MAX_RECEIPT_BYTES = 5_000_000;

const FILES = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER = "application/vnd.google-apps.folder";
const FOLDER_MARKER = "receipt-folder-v1";
const FILE_MARKER = "receipt-v1";
const FIELDS = "id,mimeType,appProperties,ownedByMe,shared,trashed,size";

type DriveFile = {
  id: string;
  mimeType: string;
  appProperties?: { sheetlog?: string; receiptKey?: string };
  ownedByMe: boolean;
  shared: boolean;
  trashed: boolean;
  size?: string;
};

function checkId(id: unknown): asserts id is string {
  if (!isReceiptDriveId(id)) {
    throw new Error("Invalid Drive receipt ID.");
  }
}

// Keep bearer tokens and private media out of URLs, caches and error details.
async function request(token: string, url: string, init: RequestInit = {}) {
  const response = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...init.headers },
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
  });
  if (!response.ok) {
    throw new GoogleApiError({
      status: response.status,
      message: `Google Drive receipt request failed (${response.status}).`,
    });
  }
  return response;
}

export async function generateReceiptDriveId(token: string): Promise<string> {
  const response = await request(token, `${FILES}/generateIds?count=1&space=drive`);
  const { ids } = await response.json();
  const id = Array.isArray(ids) ? ids[0] : null;
  checkId(id);
  return id;
}

function privateFolder(file: DriveFile): boolean {
  return (
    file.ownedByMe === true &&
    file.shared === false &&
    file.trashed === false &&
    file.mimeType === FOLDER &&
    file.appProperties?.sheetlog === FOLDER_MARKER
  );
}

async function receiptFolder(token: string): Promise<string> {
  // Recheck sharing on each upload. A user may have moved or shared the folder.
  const query = new URLSearchParams({
    q: `'root' in parents and 'me' in owners and trashed=false and mimeType='${FOLDER}' and appProperties has { key='sheetlog' and value='${FOLDER_MARKER}' }`,
    fields: `files(${FIELDS})`,
    spaces: "drive",
  });
  const result = await request(token, `${FILES}?${query}`);
  const { files }: { files: DriveFile[] } = await result.json();
  const existing = files.find(privateFolder);
  if (existing) {
    checkId(existing.id);
    return existing.id;
  }

  // Omit parents to create in My Drive root, independent of Sheet permissions.
  const created = await request(token, `${FILES}?ignoreDefaultVisibility=true&fields=${FIELDS}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "SheetLog Receipts",
      mimeType: FOLDER,
      appProperties: { sheetlog: FOLDER_MARKER },
    }),
  });
  const folder: DriveFile = await created.json();
  if (!privateFolder(folder)) {
    throw new Error("Could not create a private receipts folder.");
  }
  checkId(folder.id);
  return folder.id;
}

function checkTypeAndSize(mimeType: string, size: number) {
  if (mimeType !== "image/jpeg" && mimeType !== "application/pdf") {
    throw new Error("Receipts must be JPEG images or PDFs.");
  }
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_RECEIPT_BYTES) {
    throw new Error("A receipt must be nonempty and at most 5 MB.");
  }
}

async function checkSignature(blob: Blob) {
  const header = new Uint8Array(await blob.slice(0, 5).arrayBuffer());
  const valid =
    blob.type === "image/jpeg"
      ? header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff
      : new TextDecoder().decode(header) === "%PDF-";
  if (!valid) throw new Error("The receipt does not match its file type.");
}

async function readFile(token: string, id: string, signal?: AbortSignal): Promise<DriveFile> {
  checkId(id);
  const response = await request(token, `${FILES}/${id}?fields=${FIELDS}`, { signal });
  const file: DriveFile = await response.json();
  // Sheet cells can be edited. Never download arbitrary Drive IDs from them.
  if (
    file.id !== id ||
    file.ownedByMe !== true ||
    file.trashed !== false ||
    file.appProperties?.sheetlog !== FILE_MARKER
  ) {
    throw new Error("This receipt is unavailable in your Google account.");
  }
  checkTypeAndSize(file.mimeType, Number(file.size));
  return file;
}

export async function uploadReceipt(
  token: string,
  item: ReceiptItem & { driveId: string; blob: Blob },
  transactionId: string,
): Promise<void> {
  const { driveId, mimeType, blob } = item;
  checkId(driveId);
  checkTypeAndSize(mimeType, blob.size);
  if (blob.type !== mimeType) throw new Error("Unexpected receipt type.");
  await checkSignature(blob);

  // Bound private app metadata even for arbitrary transaction IDs in an existing Sheet.
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([transactionId, item.id])),
  );
  const receiptKey = btoa(String.fromCharCode(...new Uint8Array(digest)));
  const metadata = {
    id: driveId,
    name: `${driveId}.${mimeType === "image/jpeg" ? "jpg" : "pdf"}`,
    mimeType,
    parents: [await receiptFolder(token)],
    appProperties: { sheetlog: FILE_MARKER, receiptKey },
  };
  const boundary = crypto.randomUUID();
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
    JSON.stringify(metadata),
    `\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    blob,
    `\r\n--${boundary}--\r\n`,
  ]);

  let file: DriveFile;
  try {
    const response = await request(
      token,
      `${UPLOAD}?uploadType=multipart&ignoreDefaultVisibility=true&fields=${FIELDS}`,
      {
        method: "POST",
        headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
        body,
      },
    );
    file = await response.json();
  } catch (error) {
    if (!(error instanceof GoogleApiError && error.status === 409)) throw error;
    // A previous attempt may have succeeded before its response was lost.
    file = await readFile(token, driveId);
  }
  if (
    file.id !== driveId ||
    file.ownedByMe !== true ||
    file.shared !== false ||
    file.trashed !== false ||
    file.mimeType !== mimeType ||
    Number(file.size) !== blob.size ||
    file.appProperties?.sheetlog !== FILE_MARKER ||
    file.appProperties.receiptKey !== receiptKey
  ) {
    throw new Error("Could not verify the uploaded receipt.");
  }
}

export async function readReceiptMetadata(token: string, driveId: string, signal?: AbortSignal) {
  const { mimeType } = await readFile(token, driveId, signal);
  return { mimeType };
}

export async function downloadReceipt(
  token: string,
  driveId: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const file = await readFile(token, driveId, signal);
  const response = await request(token, `${FILES}/${driveId}?alt=media`, { signal });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The receipt is empty.");
  // Drive content could be replaced between metadata and media requests.
  const bytes = new Uint8Array(Number(file.size));
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.length > bytes.length) {
      await reader.cancel();
      throw new Error("The receipt changed while downloading.");
    }
    bytes.set(value, offset);
    offset += value.length;
  }
  if (offset !== bytes.length) throw new Error("Incomplete receipt download.");
  const blob = new Blob([bytes], { type: file.mimeType });
  await checkSignature(blob);
  return blob;
}
