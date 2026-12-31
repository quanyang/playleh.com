// Run with Playwright and Chrome installed: node tests/joinLobby.browser.cjs
// Serve the checkout in memory and intercept every HTTP request, including stores.
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright");

const lobby = "https://playleh.com/joinLobby";
const tag = "https://www.googletagmanager.com/gtag/js?id=G-B77QZL1F56";
const apple = "https://apps.apple.com/app/apple-store/id1546705439?pt=120505680&ct=sharelobbycode&mt=8";
const details = "details?id=com.playleh.mahjongleh&referrer=utm_source%3Dsharelobbycode";
const market = "market://" + details;
const google = "https://play.google.com/store/apps/" + details;

async function visit(browser, suffix, { android = false, analytics = false, historyBlocked = false } = {}) {
    const page = await browser.newPage({ userAgent: android ? "Android" : "iPhone" });
    try {
        const requests = [];
        const navigations = [];
        const errors = [];
        const store = android ? google : apple;
        const start = lobby + suffix;
        const session = await page.context().newCDPSession(page);
        await session.send("Page.enable");
        session.on("Page.frameRequestedNavigation", event => navigations.push(event.url));
        page.on("pageerror", error => errors.push(error.message));
        if (historyBlocked) {
            await page.addInitScript(() => {
                history.replaceState = () => { throw new DOMException("Unavailable", "SecurityError"); };
            });
        }
        await page.route("**/*", route => {
            const request = route.request();
            if (requests.length === 0) {
                requests.push({ url: request.url() });
                return route.fulfill({ path: path.resolve(__dirname, "../joinLobby.html") });
            }
            requests.push({ url: request.url(), headers: request.headers(), body: request.postData() });
            if (request.url() === tag) return route.fulfill({ contentType: "application/javascript", body: "" });
            return route.fulfill({ status: 204 });
        });
        await page.clock.install({ time: new Date("2026-12-01T12:00:00Z") });
        await page.clock.pauseAt(new Date("2026-12-01T12:01:00Z"));
        await page.goto(start);
        // Force a same-origin request even in browsers that skip automatic icon loads.
        await page.evaluate(() => fetch("/favicon-32x32.png").then(response => response.status));
        await Promise.all([page.waitForResponse(store, { timeout: 10000 }), page.clock.fastForward(1500)]);
        assert.deepEqual(errors, []);
        assert.equal(page.url(), analytics || historyBlocked ? start : lobby);
        assert.equal(await page.locator("#store-link").getAttribute("href"), store);
        assert.equal(await page.locator('meta[name="referrer"]').getAttribute("content"), "no-referrer");
        assert.equal(await page.evaluate(() => !!window.dataLayer), analytics);
        assert.deepEqual(navigations.filter(url => url.startsWith("market:")), android ? [market] : []);
        assert.equal(requests.shift().url, start.split("#")[0]);
        assert.equal(requests.filter(r => r.url === tag).length, analytics ? 1 : 0);
        assert.ok(requests.some(r => r.url === store));
        assert.ok(requests.some(r => r.url === "https://playleh.com/favicon-32x32.png"));
        for (const { url, headers, body } of requests) {
            assert.ok(url === store || (analytics && url === tag) ||
                /^https:\/\/playleh\.com\/(favicon[^/]*\.(png|ico)|apple-touch-icon\.png|site\.webmanifest)$/.test(url), url);
            assert.equal(headers.referer, undefined);
            assert.equal(body, null);
            assert.ok(!JSON.stringify({ url, headers }).includes("000042"));
        }
    } finally {
        await page.close();
    }
}

(async () => {
    const browser = await chromium.launch({ channel: "chrome" });
    try {
        await visit(browser, "?watch=001234&pin=000042");
        await visit(browser, "?watch=001234&pin=000042", { android: true });
        await visit(browser, "?watch=001234&pin=000042", { historyBlocked: true });
        for (const suffix of [
            "?code=001234&watch=001234&pin=000042#no_universal_links",
            "?pin", "?pin=&pin=000042", "?watch=001234&P%49N=bad%", "?watch=001234%26pin%3D000042",
            "?watch=001234#pin=000042",
        ]) await visit(browser, suffix);
        await visit(browser, "?watch=001234", { analytics: true });
        await visit(browser, "?code=001234#no_universal_links", { analytics: true, android: true });
        await visit(browser, "", { analytics: true });
        console.log("PASS joinLobby store routing, history, referrer and analytics checks");
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
