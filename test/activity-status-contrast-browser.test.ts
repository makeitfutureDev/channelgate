import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("Activity status labels and the attention count meet 4.5:1 on their painted backgrounds", {
  skip: !process.env.CG_BROWSER_MODULE, timeout: 15_000,
}, async t => {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE!);
  const browser = await chromium.launch({ executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<main style="background:var(--panel)">
    <span class="pill waiting"><span class="pill-label">Waiting</span></span>
    <span class="pill done"><span class="pill-label">Completed</span></span>
    <span class="nav-attention">3</span></main>`);
  for (const sheet of ["theme", "layout"]) {
    await page.addStyleTag({ content: readFileSync(new URL(`../public/ui/activity/${sheet}.css`, import.meta.url), "utf8") });
  }
  const failures: string[] = [];
  for (const theme of ["light", "dark"]) {
    for (const explicit of [false, true]) {
      // Select the opposite system preference when testing a saved override.
      await page.emulateMedia({ colorScheme: explicit ? (theme === "light" ? "dark" : "light") : theme });
      const ratios = await page.evaluate(({ theme, explicit }: { theme: string; explicit: boolean }) => {
        const { document, getComputedStyle } = globalThis;
        if (explicit) document.documentElement.dataset.theme = theme;
        else delete document.documentElement.dataset.theme;
        const ctx = document.createElement("canvas").getContext("2d")!;
        const paint = (color: string) => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); };
        const luminance = () => {
          const pixel = ctx.getImageData(0, 0, 1, 1).data;
          const [r, g, b] = Array.from(pixel).slice(0, 3).map(byte => {
            const c = byte / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        return Array.from(document.querySelectorAll(".pill-label, .nav-attention"), label => {
          const stack = [];
          for (let el: Element | null = label; el; el = el.parentElement) stack.push(el);
          for (const el of stack.reverse()) paint(getComputedStyle(el).backgroundColor);
          const background = luminance();
          paint(getComputedStyle(label).color);
          const ink = luminance();
          return { label: label.textContent, ratio: (Math.max(ink, background) + 0.05) / (Math.min(ink, background) + 0.05) };
        });
      }, { theme, explicit });
      for (const { label, ratio } of ratios) {
        const measurement = `${explicit ? "explicit" : "system"} ${theme} ${label}: ${ratio.toFixed(2)}:1`;
        t.diagnostic(measurement);
        if (ratio < 4.5) failures.push(measurement);
      }
    }
  }
  assert.deepEqual(failures, []);
});
