const RECEIPT_URL_PREFIX = "https://drive.google.com/file/d/";
const RECEIPT_URL_SUFFIX = "/view";

export function isReceiptDriveId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

export function receiptDriveUrl(id: string): string {
  if (!isReceiptDriveId(id)) throw new Error("Invalid receipt file ID");
  return `${RECEIPT_URL_PREFIX}${id}${RECEIPT_URL_SUFFIX}`;
}

/** An unrecognized cell must never be overwritten, even if one line is valid. */
export function parseReceiptLinks(value: unknown): string[] | null {
  if (value === undefined || value === null || value === "") return [];
  if (typeof value !== "string") return null;
  const ids = new Set<string>();
  for (const url of value.split("\n")) {
    const id = url.slice(RECEIPT_URL_PREFIX.length, -RECEIPT_URL_SUFFIX.length);
    if (!isReceiptDriveId(id) || url !== receiptDriveUrl(id)) return null;
    ids.add(id);
  }
  return [...ids];
}

export function receiptLinkCell(ids: string[]) {
  // An empty CellData with the same update mask clears the final link.
  if (!ids.length) return {};
  const urls = ids.map(receiptDriveUrl);
  let startIndex = 0;
  const textFormatRuns = urls.map((uri) => {
    const run = { startIndex, format: { link: { uri } } };
    startIndex += uri.length + 1;
    return run;
  });
  return { userEnteredValue: { stringValue: urls.join("\n") }, textFormatRuns };
}
