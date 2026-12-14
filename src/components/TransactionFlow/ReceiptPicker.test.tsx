import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReceiptItem } from "../../lib/receipts";
import { MAX_RECEIPTS } from "../../lib/receiptDrive";
import { ReceiptPicker } from "./ReceiptPicker";
import { preparePhoto, prepareReceipt } from "./receiptMedia";

vi.mock("./ReceiptPreview", () => ({
  ReceiptPreview: ({ item }: { item: ReceiptItem }) => <span>{item.id}</span>,
  ReceiptViewer: ({ onClose }: { onClose: () => void }) => (
    <button type="button" onClick={onClose}>Close preview</button>
  ),
  useReceiptFile: (item: ReceiptItem) => ({ data: item.blob }),
}));

vi.mock("./receiptMedia", async (importOriginal) => {
  const original = await importOriginal<typeof import("./receiptMedia")>();
  return { ...original, preparePhoto: vi.fn(), prepareReceipt: vi.fn(original.prepareReceipt) };
});

const photo = {
  id: "photo-id",
  name: "meal.jpg",
  mimeType: "image/jpeg",
  blob: new Blob(["image"], { type: "image/jpeg" }),
};

function Harness({ initial = [], onRetry }: {
  initial?: ReceiptItem[];
  onRetry?: () => void;
}) {
  const [items, setItems] = useState(initial);
  return <ReceiptPicker value={items} onChange={setItems} onRetry={onRetry} />;
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const pdf = (name: string) => new File(["%PDF-1.7"], name, { type: "application/pdf" });

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("ReceiptPicker", () => {
  it("opens the quick camera before review and adds a captured photo only once", async () => {
    const user = userEvent.setup();
    render(<StrictMode><Harness initial={[{ ...photo, id: "old", name: "old.jpg" }]} /></StrictMode>);
    const input = screen.getByLabelText("Quick camera file");
    const clicked = vi.fn();
    input.addEventListener("click", clicked);
    await user.click(button("Take receipt photo"));
    expect(clicked).toHaveBeenCalledOnce();
    expect(input).toHaveAttribute("capture", "environment");
    expect(input).not.toHaveAttribute("multiple");
    fireEvent.change(input, { target: { files: [] } });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(button("Manage receipts, 1 attached")).toBeEnabled();
    expect(prepareReceipt).not.toHaveBeenCalled();

    vi.mocked(prepareReceipt).mockResolvedValueOnce(photo);
    await user.upload(input, new File(["bytes"], "meal.jpg", { type: "image/jpeg" }));
    expect(await screen.findByRole("button", { name: "Crop meal.jpg" })).toBeEnabled();
    expect(button("View old.jpg")).toBeEnabled();
    expect(prepareReceipt).toHaveBeenCalledOnce();
    await user.click(button("Done"));
    await user.click(button("Manage receipts, 2 attached"));
    expect(prepareReceipt).toHaveBeenCalledOnce();
  });

  it("keeps the attachment picker available when the camera reaches its limit", async () => {
    const user = userEvent.setup();
    const items = Array.from({ length: MAX_RECEIPTS }, (_, i) =>
      ({ ...photo, id: String(i), name: `${i}.jpg` }));
    render(<Harness initial={items} />);
    expect(button("Take receipt photo")).toBeDisabled();
    await user.click(button(/Manage receipts/));
    await user.click(button("Remove 0.jpg"));
    await user.click(button("Done"));
    expect(button("Take receipt photo")).toBeEnabled();
  });

  it("supports the rear camera, multiple photos and PDFs while keeping unmodified items", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(button("Attach receipt"));
    const camera = screen.getByLabelText("Take photo file");
    expect(camera).toHaveAttribute("capture", "environment");
    expect(camera).not.toHaveAttribute("multiple");
    expect(screen.getByLabelText("Photos file")).toHaveAttribute("multiple");
    expect(screen.getByLabelText("Photos file")).not.toHaveAttribute("capture");
    vi.mocked(prepareReceipt).mockResolvedValueOnce(photo);
    await user.upload(camera, new File(["bytes"], "meal.jpg", { type: "image/jpeg" }));
    await user.upload(screen.getByLabelText("PDF file"), [pdf("one.pdf"), pdf("two.pdf")]);
    expect(button("Crop meal.jpg")).toBeEnabled();
    expect(screen.queryByRole("button", { name: /Crop .*pdf/ })).not.toBeInTheDocument();
    await user.click(button("View one.pdf"));
    await user.click(button("Close preview"));
    await user.click(button("Remove one.pdf"));
    await user.click(button("Replace two.pdf"));
    expect(screen.getByLabelText("PDF file")).not.toHaveAttribute("multiple");
    await user.upload(screen.getByLabelText("PDF file"), pdf("three.pdf"));
    expect(button("View three.pdf")).toBeInTheDocument();
    expect(button("View meal.jpg")).toBeInTheDocument();
    expect(screen.queryByText("two.pdf")).not.toBeInTheDocument();
    await user.click(button("Done"));
    expect(button("Manage receipts, 2 attached")).toBeInTheDocument();
  });

  it("preserves an existing attachment on invalid replacement and supports retrying sync", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    render(<Harness initial={[{ ...photo, status: "error" }]} onRetry={retry} />);
    await user.click(button(/Manage receipts/));
    expect(screen.getByText("Sync failed")).toBeInTheDocument();
    await user.click(button("Retry receipt sync"));
    expect(retry).toHaveBeenCalledOnce();
    await user.click(button("Replace meal.jpg"));
    const bad = new File(["html"], "bad.pdf", { type: "application/pdf" });
    await user.upload(screen.getByLabelText("PDF file"), bad);
    expect(await screen.findByRole("alert")).toHaveTextContent("valid PDF");
    await user.click(button("Cancel"));
    expect(button("View meal.jpg")).toBeInTheDocument();
  });

  it("checks capacity before decoding an oversized batch", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(button("Attach receipt"));
    await user.upload(screen.getByLabelText("PDF file"),
      Array.from({ length: MAX_RECEIPTS + 1 }, (_, index) => pdf(`${index}.pdf`)),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(`up to ${MAX_RECEIPTS}`);
    expect(prepareReceipt).not.toHaveBeenCalled();
  });

  it("explains that removing a linked receipt preserves the original file", async () => {
    const user = userEvent.setup();
    render(<Harness initial={[{ ...photo, driveId: "drive-id", status: "synced" }]} />);
    await user.click(button(/Manage receipts/));
    await user.click(button("Remove meal.jpg"));
    expect(screen.getByText(/original file stays in Google Drive/)).toBeInTheDocument();
    expect(screen.queryByText("meal.jpg")).not.toBeInTheDocument();
  });

  it("can retry a failed unlink after the last file has been removed", async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    render(<ReceiptPicker value={[]} syncError="Couldn’t update the Sheet." onChange={vi.fn()} onRetry={retry} />);
    await user.click(button(/receipt sync failed/));
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t update the Sheet.");
    await user.click(button("Retry receipt sync"));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("applies a new cropped item using drag and arrow adjustments", async () => {
    vi.stubGlobal("URL", { createObjectURL: () => "blob:photo", revokeObjectURL: vi.fn() });
    vi.mocked(preparePhoto).mockResolvedValueOnce({ ...photo, id: "cropped-id" });
    const user = userEvent.setup();
    render(<Harness initial={[photo]} />);
    await user.click(button(/Manage receipts/));
    await user.click(button("Crop meal.jpg"));
    expect(button("Apply crop")).toBeDisabled();
    const handle = button(/top left crop corner/);
    const frame = handle.parentElement as HTMLElement;
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 300));
    Object.defineProperty(handle, "hasPointerCapture", { value: () => true });
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 1, clientY: 1 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 21, clientY: 61 });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    fireEvent.keyDown(button(/bottom right crop corner/), { key: "ArrowUp" });
    await user.click(button("Apply crop"));
    expect(preparePhoto).toHaveBeenCalledWith(photo.blob, photo.name, {
      top: 20, left: 11, bottom: 1, right: 0,
    });
    expect(await screen.findByText("cropped-id")).toBeInTheDocument();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:photo");
  });

  it("drops a pending import on unmount", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    let finish: (result: ReceiptItem) => void = () => {};
    const work = new Promise<ReceiptItem>((resolve) => { finish = resolve; });
    vi.mocked(prepareReceipt).mockReturnValueOnce(work);
    const { unmount } = render(<ReceiptPicker value={[]} onChange={onChange} />);
    await user.click(button("Attach receipt"));
    await user.upload(screen.getByLabelText("PDF file"), pdf("one.pdf"));
    await waitFor(() => expect(button("Done")).toBeDisabled());
    unmount();
    finish(photo);
    await work;
    expect(onChange).not.toHaveBeenCalled();
  });
});
