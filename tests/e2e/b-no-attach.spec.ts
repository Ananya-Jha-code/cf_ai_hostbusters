// Checklist B: the starter's image attachment is gone. No file input or
// attach button, no drop overlay, and a pasted image adds nothing. Drag
// and paste are synthetic DOM events carrying a real image File, which is
// what the starter's handlers listened for.
import { expect, openApp, test } from "./fixtures";

// A 1x1 transparent PNG.
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

test("no attach button, drop overlay or image paste", async ({
  page,
  shot
}) => {
  await openApp(page);
  const chat = page.locator("main > aside");
  const box = page.getByPlaceholder("Ask about a hostname...");

  await expect(page.locator('input[type="file"]')).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /attach|image|photo|file/i })
  ).toHaveCount(0);
  await shot("chat-input");

  // Drag an image over the chat, then drop it.
  await chat.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "pixel.png", { type: "image/png" }));
    for (const type of ["dragenter", "dragover"]) {
      el.dispatchEvent(
        new DragEvent(type, {
          dataTransfer: dt,
          bubbles: true,
          cancelable: true
        })
      );
    }
  }, PNG_BASE64);
  await shot("dragging-image");
  await expect(page.getByText(/drop/i)).toHaveCount(0);
  await chat.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "pixel.png", { type: "image/png" }));
    el.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer: dt,
        bubbles: true,
        cancelable: true
      })
    );
  }, PNG_BASE64);

  // Paste an image into the chat box.
  await box.click();
  await box.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "pixel.png", { type: "image/png" }));
    el.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true
      })
    );
  }, PNG_BASE64);
  await shot("after-drop-and-paste");

  await expect(box).toHaveValue("");
  await expect(chat.locator("img")).toHaveCount(0);
  await expect(chat.getByText("pixel.png")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Send message" })
  ).toBeDisabled();
});
