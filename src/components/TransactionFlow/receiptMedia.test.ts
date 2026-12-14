import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_RECEIPT_BYTES } from "../../lib/receiptDrive";
import { preparePhoto, prepareReceipt } from "./receiptMedia";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockRasterizer() {
  const context = { fillRect: vi.fn(), drawImage: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    context as unknown as CanvasRenderingContext2D,
  );
  const encode = vi.spyOn(HTMLCanvasElement.prototype, "toBlob")
    .mockImplementation((callback, type) => callback(new Blob(["pixels"], { type })));
  vi.stubGlobal("URL", { createObjectURL: () => "blob:receipt", revokeObjectURL: vi.fn() });
  vi.stubGlobal("Image", class {
    naturalWidth = 3200;
    naturalHeight = 1600;
    decode = async () => {};
  });
  return { context, encode };
}

describe("receipt media", () => {
  it("encodes the original and thumbnail from pixels, without the source metadata", async () => {
    const { context, encode } = mockRasterizer();
    encode.mockImplementationOnce((callback) => callback(new Blob([new Uint8Array(700_000)])));
    const receipt = await prepareReceipt(new File(["GPS data"], "bank.PNG", { type: "image/png" }));
    expect(receipt.name).toBe("bank.jpg");
    expect(await receipt.blob?.text()).toBe("pixels");
    expect(receipt.thumbnail?.type).toBe("image/jpeg");
    expect(context.drawImage.mock.calls.map((args) => args.slice(1))).toEqual([
      [0, 0, 3200, 1600, 0, 0, 2048, 1024],
      [0, 0, 3200, 1600, 0, 0, 160, 80],
    ]);
    expect(encode.mock.calls.map((args) => args[2])).toEqual([0.86, 0.72, 0.75]);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:receipt");
  });

  it("crops both outputs in source coordinates and never enlarges the image", async () => {
    const { context } = mockRasterizer();
    await preparePhoto(new Blob(["photo"]), "copy.jpg", {
      top: 20, left: 30, right: 40, bottom: 50,
    });
    expect(context.drawImage.mock.calls.map((args) => args.slice(1))).toEqual([
      [960, 320, 960, 480, 0, 0, 960, 480],
      [960, 320, 960, 480, 0, 0, 160, 80],
    ]);
  });

  it("releases the URL even when image encoding fails", async () => {
    const { encode } = mockRasterizer();
    encode.mockImplementationOnce((callback) => callback(null));
    await expect(preparePhoto(new Blob(["photo"]), "a.jpg")).rejects.toThrow("process");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:receipt");
  });

  it("checks the PDF header and size and keeps its bytes intact", async () => {
    const file = new File(["%PDF-1.7\nexample"], "slip.PDF");
    const receipt = await prepareReceipt(file);
    expect(receipt.blob?.type).toBe("application/pdf");
    expect(await receipt.blob?.text()).toBe(await file.text());
    await expect(prepareReceipt(new File(["html"], "bad.pdf"))).rejects.toThrow("valid PDF");
    await expect(prepareReceipt(new File([new Uint8Array(MAX_RECEIPT_BYTES + 1)], "big.pdf")))
      .rejects.toThrow("up to");
  });

  it("rejects empty files and non-photo content", async () => {
    await expect(prepareReceipt(new File([], "empty.jpg"))).rejects.toThrow("empty");
    await expect(prepareReceipt(new File(["bytes"], "text.txt"))).rejects.toThrow("photo or PDF");
    await expect(prepareReceipt(new File(["svg"], "image.svg", { type: "image/svg+xml" })))
      .rejects.toThrow("photo or PDF");
  });
});
