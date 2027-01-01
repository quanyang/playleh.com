// Run with Chrome and Playwright installed: node tests/landing.browser.cjs
// Intercept the public origin so neither analytics nor app stores receive test traffic.
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright");
const origin = "https://playleh.com/";
const root = path.resolve(__dirname, "..");

async function check(browser, javaScriptEnabled) {
  const page = await browser.newPage({ javaScriptEnabled });
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "www.googletagmanager.com")
      return route.fulfill({ body: "", contentType: "application/javascript" });
    if (url.origin + "/" !== origin) return route.abort();
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    try {
      await route.fulfill({ path: path.join(root, file) });
    } catch {
      errors.push(file);
      await route.abort();
    }
  });

  for (const name of ["", "game-setup.html", "supporter.html"]) {
    // Referral parameters must survive without becoming part of the preferred URL (#48).
    const referral = origin + name + "?utm_source=appagg.com";
    await page.goto(referral);
    assert.equal(page.url(), referral);
    assert.equal(await page.locator("head link[rel=canonical]").getAttribute("href"), origin + name);
    assert.equal(await page.locator("a.brand").evaluate((link) => link.href), origin);
    assert.equal(
      await page
        .locator("footer")
        .getByText("Home", { exact: true })
        .evaluate((link) => link.href),
      origin,
    );
    for (const width of [320, 390, 768, 820, 1360]) {
      await page.setViewportSize({ width, height: 844 });
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        name + " overflow " + width,
      );
      if (name !== "supporter.html") {
        const racks = name === "" ? "#instant .rack span" : ".setup-rack, #fei-tiles span";
        const gaps = await page.locator(racks).evaluateAll((groups) =>
          groups.flatMap((group) => {
            const tiles = [...group.children].map((image) => image.getBoundingClientRect());
            return tiles.slice(1).map((tile, i) => tile.left - tiles[i].right);
          }),
        );
        assert(gaps.length && gaps.every((gap) => gap === 0), "tiles must meet within a group");
      }
    }
    // Validate real images, including lazy and initially unselected previews.
    const broken = await page.locator("img").evaluateAll(async (images) => {
      await Promise.all(
        images.map((image) => {
          image.loading = "eager";
          return image.decode().catch(() => {});
        }),
      );
      return images.filter((image) => !image.naturalWidth).map((image) => image.src);
    });
    assert.deepEqual(broken, []);
    for (const platform of ["apple", "google"]) {
      const badge = page.locator('#download [data-store="' + platform + '"]');
      const target =
        platform === "apple"
          ? "https://apps.apple.com/sg/app/mahjongleh/id1546705439"
          : "https://play.google.com/store/apps/details?id=com.playleh.mahjongleh";
      assert.equal(await badge.getAttribute("href"), target);
    }
    if (!name) {
      for (const rule of ["instant", "fei", "pairs"]) {
        if (javaScriptEnabled) {
          await page.locator('[aria-controls="' + rule + '"]').click();
          const toggle = page.locator("#" + rule + " .switch");
          await toggle.press("Space");
          assert.equal(await toggle.getAttribute("aria-checked"), "false");
          assert(await page.locator("#" + rule + " [data-disabled]").isVisible());
          await toggle.press("Space");
        }
        assert(await page.locator("#" + rule + " [data-enabled]").isVisible());
      }
      if (javaScriptEnabled) {
        for (const id of ["fei-shot", "wins-shot", "green-shot", "studio-shot", "blue-shot"]) {
          await page.locator('[aria-controls="' + id + '"]').click();
          assert(await page.locator("#" + id).isVisible());
        }
      }
    } else if (name === "game-setup.html" && javaScriptEnabled) {
      for (const state of ["setup-play", "setup-editor"]) {
        await page.locator('[aria-controls="' + state + '"]').click();
        assert(await page.locator("#" + state).isVisible());
      }
      // High contrast must distinguish keyboard focus from the selected count.
      await page.emulateMedia({ forcedColors: "active" });
      const selected = page.locator(".setup-count :checked + span");
      const outline = () => selected.evaluate((el) => getComputedStyle(el).outlineStyle);
      await page.locator("#all-matching").focus();
      const unfocused = await outline();
      await page.keyboard.press("Shift+Tab");
      assert(await page.locator(".setup-count :checked:focus-visible").count());
      assert.equal(unfocused, "none");
      assert.notEqual(await outline(), "none");
      assert.equal(await selected.evaluate((el) => getComputedStyle(el).textDecorationLine), "underline");
      await page.emulateMedia({ forcedColors: "none" });
      for (const n of [4, 8, 12, 16, 20, 24, 28]) {
        await page.locator('[name="fei-count"][value="' + n + '"]').check();
        const option = page.locator("#all-matching");
        assert.equal(await option.isDisabled(), n === 4);
        assert.equal(await option.isChecked(), n === 4 || n > 16);
        if (n > 4) await option.uncheck();
        const faces = page.locator("#fei-tiles img");
        const distinct = async () => faces.evaluateAll((tiles) => new Set(tiles.map((t) => t.src)).size);
        assert.equal(await faces.count(), n);
        assert.equal(await distinct(), n / 4);
        const mentionsBlankFei = async () =>
          (await page.locator("#mix-rule").innerText()).includes("Blank Fei");
        assert.equal(await mentionsBlankFei(), n >= 12);
        if (n > 4) {
          await option.check();
          assert.equal(await distinct(), 1);
          assert.equal(await mentionsBlankFei(), false);
        }
      }
      for (const n of [4, 8]) {
        await page.locator('[name="fei-count"][value="' + n + '"]').check();
        if (n === 8) await page.locator("#all-matching").check();
        await page.locator('nav a[href="supporter.html"]').click();
        await page.goBack();
        await page.waitForFunction(
          (count) =>
            document.querySelector("#mix-count")?.textContent ===
            count + " Fei · " + (148 + count) + " tiles in play",
          n,
        );
        assert.equal(await page.locator('[name="fei-count"]:checked').inputValue(), String(n));
        assert.equal(await page.locator("#all-matching").isDisabled(), n === 4);
        assert(await page.locator("#all-matching").isChecked());
        assert.equal(await page.locator("#fei-tiles img").count(), n);
      }
      // Leaving the referral URL forces a fresh page load. Then navigate within the same document.
      await page.goto(origin + name + "#seven-pairs");
      await page.waitForSelector("#seven-pairs[open]");
      await page.goto(origin + name + "#animal-special");
      await page.waitForSelector("#animal-special[open]");
    } else if (name === "supporter.html") {
      for (const view of ["green", "studio", "blue"]) {
        await page.locator('label[for="look-' + view + '"]').click();
        assert(await page.locator("#view-" + view).isVisible());
        assert.equal(await page.locator(".supporter-images a:visible").count(), 1);
      }
    }
  }
  assert.deepEqual(errors, []);
  await page.close();
}
(async () => {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    for (const enabled of [true, false]) await check(browser, enabled);
    console.log("Three pages passed at five widths with JavaScript on and off.");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
