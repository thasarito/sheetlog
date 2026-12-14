import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  downloadReceipt,
  generateReceiptDriveId,
  MAX_RECEIPT_BYTES,
  readReceiptMetadata,
  uploadReceipt,
} from "./receiptDrive";

const files = "https://www.googleapis.com/drive/v3/files";
const folder = {
  id: "private-folder",
  ownedByMe: true,
  shared: false,
  trashed: false,
  mimeType: "application/vnd.google-apps.folder",
  appProperties: { sheetlog: "receipt-folder-v1" },
};
const pdf = "%PDF-1.4\nexample";
const receipt = {
  id: "attachment-id",
  driveId: "generated-id",
  name: "sensitive-name.pdf",
  mimeType: "application/pdf",
  blob: new Blob([pdf], { type: "application/pdf" }),
};
const file = {
  ...folder,
  id: receipt.driveId,
  mimeType: receipt.mimeType,
  size: String(receipt.blob.size),
  appProperties: { sheetlog: "receipt-v1" },
};

const fetchMock = vi.fn<typeof fetch>();
const folderResult = () => Response.json({ files: [folder] });
async function uploadMetadata(init?: RequestInit) {
  const body = await (init?.body as Blob).text();
  return JSON.parse(body.split("\r\n\r\n")[1].split("\r\n")[0]);
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock.mockReset());
  vi.stubGlobal("crypto", webcrypto);
});
afterEach(() => vi.unstubAllGlobals());

describe("Drive receipt uploads", () => {
  it("allocates an authenticated ID before upload and rejects malformed IDs", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ ids: ["a_b-1"] }))
      .mockResolvedValueOnce(Response.json({ ids: ["../files"] }));
    await expect(generateReceiptDriveId("token")).resolves.toBe("a_b-1");
    expect(fetchMock).toHaveBeenCalledWith(
      `${files}/generateIds?count=1&space=drive`,
      expect.objectContaining({
        headers: { Authorization: "Bearer token" },
        cache: "no-store",
      }),
    );
    await expect(generateReceiptDriveId("token")).rejects.toThrow("Invalid");
  });

  it("ignores shared, unowned and unmarked folders and uses a private My Drive folder and opaque names", async () => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          files: [
            { ...folder, id: "shared", shared: true },
            { ...folder, id: "other", ownedByMe: false },
            { ...folder, id: "lookalike", appProperties: {} },
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json(folder))
      .mockImplementationOnce(async (_, init) =>
        Response.json({ ...file, ...(await uploadMetadata(init)) }),
      );
    await uploadReceipt("token", receipt, "transaction-id");

    const [[listUrl], [folderUrl, create], [uploadUrl, upload]] = fetchMock.mock.calls;
    expect(new URL(String(listUrl)).searchParams.get("q")).toContain("'root' in parents");
    expect(String(folderUrl)).toContain("ignoreDefaultVisibility=true");
    expect(JSON.parse(String(create?.body))).toEqual({
      name: "SheetLog Receipts",
      mimeType: folder.mimeType,
      appProperties: folder.appProperties,
    });
    expect(String(uploadUrl)).toContain("/upload/drive/v3/files?uploadType=multipart");
    expect(String(uploadUrl)).toContain("ignoreDefaultVisibility=true");
    const boundary = new Headers(upload?.headers).get("Content-Type")?.split("boundary=")[1];
    const body = await (upload?.body as Blob).text();
    expect(body).toContain(
      `--${boundary}\r\nContent-Type: application/pdf\r\n\r\n${pdf}\r\n--${boundary}--`,
    );
    expect(body).not.toContain(receipt.name);
    expect(body).not.toContain("transaction-id");
    expect(await uploadMetadata(upload)).toEqual({
      id: receipt.driveId,
      name: "generated-id.pdf",
      mimeType: receipt.mimeType,
      parents: [folder.id],
      appProperties: { sheetlog: "receipt-v1", receiptKey: expect.any(String) },
    });
  });

  it("does not send the file if a new folder cannot be verified as private", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ files: [] }))
      .mockResolvedValueOnce(Response.json({ ...folder, shared: true }));
    await expect(uploadReceipt("token", receipt, "tx")).rejects.toThrow("private");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reconciles a timed-out upload on 409 only for the same attachment and transaction", async () => {
    let original: unknown;
    fetchMock.mockResolvedValueOnce(folderResult()).mockImplementationOnce(async (_, init) => {
      original = { ...file, ...(await uploadMetadata(init)) };
      throw new TypeError("Connection lost");
    });
    await expect(uploadReceipt("token", receipt, "tx")).rejects.toThrow("Connection lost");

    for (const transactionId of ["tx", "other"]) {
      fetchMock
        .mockResolvedValueOnce(folderResult())
        .mockResolvedValueOnce(new Response(null, { status: 409 }))
        .mockResolvedValueOnce(Response.json(original));
      const retry = uploadReceipt("fresh-token", receipt, transactionId);
      if (transactionId === "tx") await expect(retry).resolves.toBeUndefined();
      else await expect(retry).rejects.toThrow("verify");
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.stringContaining(`${files}/generated-id?fields=`),
        expect.objectContaining({ headers: { Authorization: "Bearer fresh-token" } }),
      );
    }
  });

  it("does not send mislabeled files or expose private Drive error details", async () => {
    const blob = new Blob(["<html>"], { type: receipt.mimeType });
    await expect(uploadReceipt("token", { ...receipt, blob }, "tx")).rejects.toThrow("file type");
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock
      .mockResolvedValueOnce(folderResult())
      .mockResolvedValueOnce(new Response(receipt.name, { status: 403 }));
    await expect(uploadReceipt("token", receipt, "tx")).rejects.toMatchObject({
      status: 403,
      message: "Google Drive receipt request failed (403).",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("Drive receipt previews", () => {
  it("retrieves only the MIME type for metadata and downloads a bounded JPEG or PDF on demand", async () => {
    const image = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    fetchMock
      .mockResolvedValueOnce(Response.json(file))
      .mockResolvedValueOnce(Response.json(file))
      .mockResolvedValueOnce(new Response(pdf))
      .mockResolvedValueOnce(Response.json({ ...file, mimeType: "image/jpeg", size: "4" }))
      .mockResolvedValueOnce(new Response(image));
    const { signal } = new AbortController();
    expect(await readReceiptMetadata("token", file.id)).toEqual({ mimeType: file.mimeType });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const blob = await downloadReceipt("token", file.id, signal);
    expect(await blob.text()).toBe(pdf);
    expect(blob.type).toBe(receipt.mimeType);
    expect(fetchMock).toHaveBeenLastCalledWith(
      `${files}/generated-id?alt=media`,
      expect.objectContaining({
        headers: { Authorization: "Bearer token" },
        signal,
      }),
    );
    expect((await downloadReceipt("new-token", file.id)).type).toBe("image/jpeg");
  });

  it("never requests media for invalid IDs, non-receipts, or oversized files", async () => {
    await expect(downloadReceipt("token", "../files")).rejects.toThrow("Invalid");
    expect(fetchMock).not.toHaveBeenCalled();
    for (const overrides of [
      { ownedByMe: false },
      { trashed: true },
      { appProperties: {} },
      { mimeType: "image/svg+xml" },
      { size: String(MAX_RECEIPT_BYTES + 1) },
    ]) {
      fetchMock.mockResolvedValueOnce(Response.json({ ...file, ...overrides }));
      await expect(downloadReceipt("token", file.id)).rejects.toThrow();
    }
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes("alt=media"))).toBe(true);
  });

  it("rejects oversized, truncated or mislabeled content after the metadata check", async () => {
    for (const content of [`${pdf}!`, pdf.slice(1), pdf.replace("%PDF-", "<svg>")]) {
      fetchMock
        .mockResolvedValueOnce(Response.json(file))
        .mockResolvedValueOnce(new Response(content));
      await expect(downloadReceipt("token", file.id)).rejects.toThrow();
    }
  });
});
