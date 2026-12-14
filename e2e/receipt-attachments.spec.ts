import { expect, type Page, test } from "@playwright/test";

// Run with VITE_DEV_MODE=true. Keep the same storage across reloads within the test.
test.use({
  viewport: { width: 390, height: 844 },
  reducedMotion: "reduce",
  storageState: { cookies: [], origins: [] },
  serviceWorkers: "block",
});

async function startExpense(page: Page) {
  await page.goto("/app");
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
  await button("Dining Out").click();
  await button("Done").click();
  const keypad = page.getByRole("group", { name: "Amount keypad" });
  for (const digit of "25") await keypad.getByRole("button", { name: digit }).click();
  await button("Cash").click();
  await page.getByPlaceholder("Add a note...").fill("Lunch receipt");
  await button("Attach receipt").click();
  return button;
}

function savedTransactions(page: Page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("sheetlog.mock.transactions") ?? "[]"));
}

async function openSavedExpense(page: Page) {
  await page.reload();
  await page.getByRole("button", { name: "Collapse transaction entry" }).click();
  await page.getByTestId("home-carousel-viewport").press("ArrowRight");
  const history = page.getByLabel("Transactions, slide 2 of 3");
  await expect(history).toHaveAttribute("aria-hidden", "false");
  const row = history.getByRole("button", { name: /Dining Out.*Lunch receipt/ });
  await expect(row).toBeVisible();
  return row;
}

test("crops a camera photo, saves a PDF alongside it, and unlinks receipts from history", async ({
  page,
}) => {
  // Generate real browser-decodable files without storing test receipts in the repo.
  await page.setContent("<h1>Lunch</h1><p>Total 25</p>");
  const photo = await page.screenshot({
    clip: { x: 0, y: 0, width: 200, height: 300 },
    scale: "css",
  });
  const pdf = await page.pdf();
  const driveRequests: string[] = [];
  await page.route(/googleapis\.com\/(upload\/)?drive\//, async (route) => {
    driveRequests.push(route.request().url());
    await route.abort();
  });
  const button = await startExpense(page);
  const camera = page.waitForEvent("filechooser");
  await button("Take photo").click();
  const chooser = await camera;
  expect(await chooser.element().getAttribute("capture")).toBe("environment");
  await chooser.setFiles({ name: "meal.png", mimeType: "image/png", buffer: photo });
  await button("Crop meal.jpg").click();
  await button(/top left crop corner/).press("ArrowRight");
  await button("Apply crop").click();
  await button("View meal.jpg").click();
  const preview = page.getByRole("img", { name: "Receipt", exact: true });
  await expect(preview).toHaveJSProperty("naturalWidth", 198);
  await expect(preview).toHaveJSProperty("naturalHeight", 300);
  await button("Close receipt").click();
  await page.getByLabel("PDF file").setInputFiles({
    name: "bill.pdf",
    mimeType: "application/pdf",
    buffer: pdf,
  });
  await button("View bill.pdf").click();
  await expect(page.getByTitle("PDF receipt")).toHaveAttribute("src", /^blob:/);
  await expect(page.getByRole("link", { name: "Download PDF" })).toHaveAttribute(
    "download",
    "bill.pdf",
  );
  await button("Close receipt").click();
  await button("Done").click();
  await expect(button("Manage receipts, 2 attached")).toBeVisible();
  await button("Submit").click();
  await expect(page.getByText("Payment Successful")).toBeVisible();

  const row = await openSavedExpense(page);
  await expect(row.getByTestId("receipt-thumbnail")).toHaveText("2");
  await row.click();
  const editCamera = page.locator(".amount-actions").getByRole("button", { name: "Take receipt photo" });
  await expect(editCamera).toBeInViewport({ ratio: 1 });
  await expect(editCamera).toHaveText("");
  await button("Manage receipts, 2 attached").click();
  await expect(page.getByText("On this device")).toHaveCount(2);
  await button("Remove bill.pdf").click();
  await button("Done").click();
  await button("Save").click();
  await expect(page.getByText("Payment Successful")).toBeVisible();

  const updated = await openSavedExpense(page);
  await expect(updated.getByTestId("receipt-thumbnail").locator("img")).toHaveJSProperty(
    "naturalHeight",
    160,
  );
  await updated.click();
  await button("Manage receipts, 1 attached").click();
  await button("View meal.jpg").click();
  await expect(preview).toHaveJSProperty("naturalWidth", 198);
  await button("Close receipt").click();
  await button("Remove meal.jpg").click();
  await button("Done").click();
  await button("Save").click();
  await expect(page.getByText("Payment Successful")).toBeVisible();

  const unlinked = await openSavedExpense(page);
  await expect(unlinked.getByTestId("receipt-thumbnail")).toHaveCount(0);
  await unlinked.click();
  await expect(button("Attach receipt")).toBeEnabled();
  expect(driveRequests).toEqual([]);
});

test("saves gallery photos offline and keeps a replacement after reconnecting", async ({
  page,
  context,
}) => {
  const button = await startExpense(page);
  await context.setOffline(true);
  const gallery = page.getByLabel("Photos file");
  await gallery.setInputFiles([
    "public/apple-icon-180.png",
    "public/manifest-icon-192.maskable.png",
  ]);
  await button("Replace apple-icon-180.jpg").click();
  await gallery.setInputFiles("public/manifest-icon-512.maskable.png");
  await expect(button("View manifest-icon-512.maskable.jpg")).toBeVisible();
  await button("Done").click();
  await button("Submit").click();
  await expect(page.getByText("Saved locally and will sync to Google Sheets.")).toBeVisible();

  expect(await savedTransactions(page)).toHaveLength(0);
  await context.setOffline(false);
  await expect.poll(() => savedTransactions(page)).toHaveLength(1);
  const row = await openSavedExpense(page);
  await row.click();
  await button("Manage receipts, 2 attached").click();
  await expect(button("View manifest-icon-192.maskable.jpg")).toBeVisible();
  await expect(button("View manifest-icon-512.maskable.jpg")).toBeVisible();
  await expect(button("View apple-icon-180.jpg")).toHaveCount(0);
});

test("a failed device write keeps the camera draft available for retry", async ({ page }) => {
  const button = await startExpense(page);
  await page.getByLabel("Take photo file").setInputFiles("public/apple-icon-180.png");
  await expect(button("View apple-icon-180.jpg")).toBeVisible();
  await button("Done").click();

  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === "receipts") {
        IDBObjectStore.prototype.put = put;
        throw new DOMException("Storage full", "QuotaExceededError");
      }
      return put.call(this, value, key);
    };
  });
  await button("Submit").click();
  await expect(page.getByText(/Check device storage/).first()).toBeVisible();
  expect(await savedTransactions(page)).toHaveLength(0);
  await button("Manage receipts, 1 attached").click();
  await expect(button("View apple-icon-180.jpg")).toBeVisible();
  await button("Done").click();
  await button("Submit").click();
  await expect.poll(() => savedTransactions(page)).toHaveLength(1);
  const history = await openSavedExpense(page);
  await expect(history.getByTestId("receipt-thumbnail").locator("img")).toBeVisible();
});
