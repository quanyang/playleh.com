// Optional browser regression. Run from the repository root with Playwright
// and Chrome installed: node tests/account-deletion.browser.cjs
// Every network request is intercepted. Neither real sign-in nor deletion is used.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const path = require("node:path");
const url = "https://playleh.com/account-deletion.html";
const fake = `
const user = {uid:"qa-owner",providerData:[{providerId:"google.com",uid:"g1"}],
    get metadata() { return {creationTime:"Thu, 01 Jan 2026 12:00:00 GMT",lastSignInTime:window.recent?"Thu, 01 Jan 2026 12:20:00 GMT":"Thu, 24 Dec 2026 12:00:00 GMT"}; }};
const replacement = {uid:"qa-new",providerData:[{providerId:"google.com",uid:"g1"}]};
export function initializeAuth(){return {currentUser:null,authStateReady:()=>window.stall?new Promise(()=>{}):Promise.resolve(), onIdTokenChanged(f) {this.listener=f;}}}
export class GoogleAuthProvider{setCustomParameters(){}}
export class OAuthProvider{static credentialFromResult(){return {accessToken:"test-apple"}}}
export const inMemoryPersistence={}, browserPopupRedirectResolver={};
export async function signInWithPopup(auth){
if (window.failSignIn) throw {code:window.failSignIn};
if (window.hidePopup) await new Promise(resolve => window.showPopup = resolve);
if (window.failAfterPopup) throw {code:window.failAfterPopup};
if (window.replaced) {replacement.providerData[0].uid=window.replaced;auth.currentUser=replacement;return {user:replacement}}
if (window.late) {
    window.finish=()=>{const late=window.lateOther?replacement:window.lateSame?Object.create(user):user;auth.currentUser=late;auth.listener(late)};
    throw {code:"auth/popup-closed-by-user"};
}
auth.currentUser=user;return {user}}
export function getAdditionalUserInfo(){return {isNewUser:window.isNew===true||!!window.replaced}}
export async function getIdToken(user,force){return force?"delete-test":"read-test"}
export async function getIdTokenResult(user,force){
    if (window.hold) await new Promise(resolve => window.releaseToken = resolve);
    if (!force) throw new Error("expected forced refresh");
    if (window.failToken) throw {code:"auth/network-request-failed"};
    return {token:"delete-test",claims:{iat:1000,auth_time:window.stale?500:999}}
}
export async function revokeAccessToken(){window.events.push("revoke")}
export async function deleteUser(){
    window.events.push("remove");
    window.warnedWhileRemoving = window.wouldWarn();
    if(window.failDelete) throw new Error("removal uncertain");
}
export async function signOut(auth){auth.currentUser=null;window.signedOut=(window.signedOut||0)+1}
`;
(async () => {
    const browser = await chromium.launch({ channel: "chrome", ignoreDefaultArgs: ["--disable-back-forward-cache"] });
    try {
        const p = await browser.newPage({ viewport: { width: 390, height: 844 } });
        p.setDefaultTimeout(10000);
        const errors = [];
        p.on("pageerror", (e) => errors.push(e.message));
        const calls = [];
        let mode = "both",
            blockedRead,
            code = 204;
        function deferRead() {
            const entered = Promise.withResolvers(),
                released = Promise.withResolvers(),
                settled = Promise.withResolvers();
            blockedRead = { entered, released, settled };
            mode = "slow";
            return blockedRead;
        }
        async function bounded(promise) {
            let id;
            try {
                await Promise.race([
                    promise,
                    new Promise((_, reject) => {
                        id = setTimeout(() => reject(new Error("membership fixture stalled")), 10000);
                    }),
                ]);
            } finally {
                clearTimeout(id);
            }
        }
        const output = process.env.DELETION_PREVIEW_DIR;
        const row = (store, state) => ({ store, state, renewal: "EXPECTED", observedAtMs: 1797407820000 });
        const both = {
            version: 1,
            asOfMs: 1797408000000,
            confirmed: true,
            stores: [row("APP_STORE", "PAID"), row("PLAY_STORE", "GRACE")],
        };
        const get = p.locator("#google-sign-in"),
            apple = p.locator("#apple-sign-in"),
            status = p.locator("#membership");
        const confirm = async () => {
            assert(await p.locator("#delete-account").isDisabled());
            await p.locator("#acknowledge-consequences").check();
            assert(await p.locator("#delete-account").isDisabled());
            await p.locator("#delete-phrase").fill("DELETE");
            await p.locator("#delete-account").click();
        };
        const origin = "https://playleh.com";
        const headers = {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Headers": "Authorization",
            "Access-Control-Allow-Methods": "DELETE, GET",
            "Cache-Control": "no-store",
        };
        await p.addInitScript(() => {
            window.events = [];
            window.wouldWarn = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
        });
        await p.route("**/*", async (route) => {
            const req = route.request(),
                u = new URL(req.url());
            if (u.pathname === "/js/account-deletion-membership.mjs" && mode === "missing-module")
                return route.abort();
            if (
                u.origin === origin &&
                /^\/(?:account-deletion.html|favicon.ico|images\/sign_in_(?:google|apple)\.png|(?:js|css|webfonts|fonts)\/[\w.-]+)$/.test(
                    u.pathname,
                )
            ) {
                return route.fulfill({
                    path: "." + u.pathname,
                    ...(u.pathname.endsWith(".mjs") ? { contentType: "text/javascript" } : {}),
                });
            }
            if (u.origin === "https://www.gstatic.com" && u.pathname.startsWith("/firebasejs/12.16.0/")) {
                return route.fulfill({
                    contentType: "text/javascript",
                    headers,
                    body: u.pathname.endsWith("/firebase-auth.js")
                        ? fake
                        : "export function initializeApp(){return {}}",
                });
            }
            if (u.origin === "https://mahjong-go.playleh.com") {
                if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
                const read = u.pathname === "/v1/account/membership";
                const h = await req.allHeaders();
                calls.push([req.method(), u.pathname]);
                if (
                    h.authorization !== "Bearer " + (read ? "read-test" : "delete-test") ||
                    h.cookie ||
                    h.referer ||
                    req.postData() ||
                    u.search
                )
                    errors.push("invalid auth or body");
                if (read) {
                    const which = mode;
                    const gate = which === "slow" ? blockedRead : null;
                    if (gate) {
                        gate.entered.resolve();
                        await gate.released.promise;
                    }
                    const response = await route
                        .fulfill({
                            status: which === "fail" ? 503 : 200,
                            headers,
                            contentType: "application/json",
                            body: JSON.stringify(both),
                        })
                        .catch(() => {});
                    if (gate) gate.settled.resolve();
                    return response;
                }
                return route.fulfill({ status: code, headers: code === 429 ? {
                    ...headers, "Access-Control-Expose-Headers":"Retry-After", "Retry-After":"60",
                } : headers });
            }
            errors.push("unexpected request " + u.origin);
            return route.abort();
        });
        await p.addInitScript(() => {
            window.addEventListener("pageshow", event => { window.restored = event.persisted; });
        });
        await p.route("**/account-deletion-bootstrap.mjs", route => route.abort());
        await p.goto(url);
        assert.match(await p.locator("#status").innerText(), /reload this page/);
        assert(await get.isHidden());
        await p.unroute("**/account-deletion-bootstrap.mjs");
        await p.addInitScript(() => {
            if (location.search === "?standalone") Object.defineProperty(navigator, "standalone", {value:true});
        });
        await p.goto(url+"?standalone");
        await p.getByText(/in Safari to sign in/).waitFor();
        assert(await get.isHidden());
        await p.goto(url);
        await p.evaluate(() => window.late = true);
        await get.click();
        await p.getByText(/Sign-in did not finish/).waitFor();
        const signedOut = await p.evaluate(() => window.signedOut);
        await p.evaluate(() => window.finish());
        await p.waitForFunction(count => window.signedOut > count, signedOut);
        assert(await get.isEnabled());
        assert.equal(await p.evaluate(() => document.activeElement.id), "google-sign-in");
        assert(await p.locator("#confirmation-panel").isHidden());
        assert.deepEqual(calls, []);
        // A different late user ends the review instead of taking it over.
        await p.evaluate(() => { window.late = false; window.lateOther = true; });
        await get.click();
        await p.getByText(/Google Play last reported/).waitFor();
        await p.locator("#acknowledge-consequences").check();
        await p.evaluate(() => window.finish());
        await p.getByText(/sign-in on this page changed/).waitFor();
        assert(await p.locator("#confirmation-panel").isHidden());
        assert.equal(await p.locator("#acknowledge-consequences").isChecked(), false);
        assert(await get.isEnabled());
        assert.deepEqual(calls.splice(0), [["GET", "/v1/account/membership"]]);
        // The same account can also arrive late as a different user object.
        await p.evaluate(() => { window.lateOther = false; });
        await get.click();
        await p.getByText(/Google Play last reported/).waitFor();
        await p.evaluate(() => { window.lateSame = true; window.finish(); });
        await p.getByText(/sign-in on this page changed/).waitFor();
        assert(await p.locator("#confirmation-panel").isHidden());
        calls.length = 0;
        for (const [code, text] of [
            ["auth/network-request-failed", /reload this page and try again/],
            ["auth/internal-error", /content blocker/],
            ["auth/user-disabled", /disabled.*Error code: auth\/user-disabled/],
            ["auth/popup-blocked", /Safari or Chrome/],
        ]) {
            await p.reload();
            await p.evaluate(value => window.failSignIn = value, code);
            await get.click();
            await p.getByText(text).waitFor();
            assert(await get.isEnabled(), code);
        }
        assert.deepEqual(calls, []);
        console.log("closed, blocked and failed sign-in windows allow another attempt");
        await p.clock.install();
        await p.reload();
        await p.clock.runFor(20_000);
        assert(await p.locator("#status").isHidden());
        await get.click();
        await p.getByText(/Google Play last reported/).waitFor();
        await p.clock.runFor(20_000);
        assert.match(await p.locator("#status").innerText(), /Sign-in verified/);
        await p.reload();
        await p.evaluate(() => { window.hidePopup = true; window.failAfterPopup = "auth/user-cancelled"; });
        await get.focus();
        await p.keyboard.press("Enter");
        await p.waitForFunction(() => !!window.showPopup);
        await p.evaluate(() => window.showPopup());
        await p.getByText(/Sign-in was cancelled/).waitFor();
        assert.equal(await p.evaluate(() => document.activeElement.id), "google-sign-in");
        await p.evaluate(() => { window.failAfterPopup = null; });
        await get.click();
        await p.clock.runFor(15_000);
        await p.getByText(/window that opened/).waitFor();
        await p.evaluate(() => window.showPopup());
        await p.getByText(/Google Play last reported/).waitFor();
        await p.clock.runFor(20_000);
        assert.match(await p.locator("#status").innerText(), /Sign-in verified/);
        calls.length = 0;
        await p.addInitScript(() => { window.stall = location.search === "?stall"; });
        await p.goto(url+"?stall");
        await p.getByText(/Loading secure sign-in/).waitFor();
        await p.clock.runFor(12_000);
        await p.getByText(/taking too long to load/).waitFor();
        assert(await get.isHidden());
        await p.clock.resume();
        await p.goto(url);
        console.log("hidden sign-in window and stalled start explain what to do");
        console.log("missing bootstrap, standalone and late provider completion passed");
        await p.reload();
        await apple.click();
        await p.getByText(/Google Play last reported/).waitFor();
        await p.getByText(/interrupted sign-in may have created an empty account/).waitFor();
        assert(await p.locator("#delete-account").isDisabled());
        assert.match(await p.locator("#verified-provider").innerText(), /Apple\. This MahjongLeh account was created on .*2026\.$/);
        await p.evaluate(() => window.stale = true);
        await confirm();
        await p.getByText(/sign-in is too old/).waitFor();
        assert.deepEqual(calls.splice(0), [["GET", "/v1/account/membership"]]);
        assert.deepEqual(await p.evaluate(() => events), []);
        await get.waitFor();
        await p.evaluate(() => { window.stale = false; window.recent = true; });
        await get.click();
        await p.getByText(/less than an hour old/).waitFor();
        assert(await p.locator("#selected-account").isHidden());
        await p.getByText(/Google Play last reported/).waitFor();
        await p.locator("#acknowledge-consequences").check();
        await p.locator("#delete-phrase").fill("delete");
        assert(await p.locator("#delete-account").isEnabled());
        calls.length = 0;
        console.log("stale session stopped before preparation or Apple revocation");
        await p.route("**/privacy-policy.html*", route => route.fulfill({
            contentType: "text/html", body: '<p id="deletion">Fixture</p>',
        }));
        await p.reload();
        await get.click();
        await p.getByText(/Google Play last reported/).waitFor();
        await p.locator("#acknowledge-consequences").check();
        await p.locator("#delete-phrase").fill("DELETE");
        await p.locator('a[href="privacy-policy.html#deletion"]').click();
        await p.waitForURL("**/privacy-policy.html#deletion");
        await p.goBack({waitUntil:"commit"});
        await p.waitForURL(url,{waitUntil:"commit"});
        await p.waitForFunction(() => window.restored === true);
        await p.getByText(/Google Play last reported/).waitFor();
        assert.equal(await p.locator("#acknowledge-consequences").isChecked(),false);
        assert.equal(await p.locator("#delete-phrase").inputValue(),"");
        assert(await p.locator("#delete-account").isDisabled());
        assert.deepEqual(calls.splice(0),Array(2).fill(["GET","/v1/account/membership"]));
        console.log("browser Back reset consent and refreshed billing");
        await p.evaluate(() => window.hold = true);
        await confirm();
        await p.waitForFunction(() => !!window.releaseToken);
        await p.locator('a[href="privacy-policy.html#deletion"]').click();
        await p.waitForURL("**/privacy-policy.html#deletion");
        await p.goBack({waitUntil:"commit"});
        await p.waitForURL(url,{waitUntil:"commit"});
        await p.evaluate(() => window.releaseToken());
        await p.getByText(/Please review and confirm deletion again/).waitFor();
        await p.getByText(/Google Play last reported/).waitFor();
        assert(await p.locator("#delete-account").isDisabled());
        assert.deepEqual(calls.splice(0), [["GET","/v1/account/membership"]]);
        console.log("browser Back during token refresh cancelled preparation and restored billing");
        await p.reload();
        await get.waitFor();
        assert.deepEqual(calls, []);
        const marks = p.locator(".provider-actions img");
        assert.equal(await marks.count(), 2);
        await marks.evaluateAll(images => Promise.all(images.map(image => image.decode())));
        for (const width of [320, 390, 601, 768, 1366]) {
            await p.setViewportSize({ width, height: 900 });
            const [google, apple] = await p.locator(".provider-actions button").evaluateAll(
                buttons => buttons.map(button => button.getBoundingClientRect().width),
            );
            assert(google > 0 && Math.abs(google - apple) < 1, `Provider widths at ${width}: ${google}, ${apple}`);
            if (output && (width === 390 || width === 1366))
                await p.screenshot({ path: path.join(output, "linked" + width + ".png"), fullPage: true });
            assert.deepEqual(
                await p.evaluate(() =>
                    [...document.querySelectorAll("h1,h2,button,a,p")]
                        .filter(
                            (e) =>
                                e.getBoundingClientRect().right > innerWidth + 1 ||
                                e.getBoundingClientRect().left < -1,
                        )
                        .map((e) => e.id),
                ),
                [],
            );
        }
        await get.click();
        await p.getByText(/Google Play last reported/).waitFor();
        assert.match(await status.innerText(), /App Store last reported paid/);
        for (const width of [320, 390, 1366]) {
            await p.setViewportSize({ width, height: 900 });
            assert.deepEqual(
                await p.evaluate(() =>
                    [...document.querySelectorAll("h1,h2,button,a,p,input,#membership")]
                        .filter(
                            (e) =>
                                e.getBoundingClientRect().right > innerWidth + 1 ||
                                e.getBoundingClientRect().left < -1,
                        )
                        .map((e) => e.id),
                ),
                [],
            );
            assert.equal((await p.locator("#acknowledge-consequences").boundingBox()).width, 18);
            if (output && (width === 390 || width === 1366))
                await p
                    .locator("#confirmation-panel")
                    .screenshot({ path: path.join(output, "review" + width + ".png") });
        }
        await confirm();
        await p.locator("#completion-panel").waitFor();
        assert.deepEqual(calls.splice(0), [
            ["GET", "/v1/account/membership"],
            ["DELETE", "/v1/account"],
        ]);
        assert.deepEqual(await p.evaluate(() => events), ["remove"]);
        assert.deepEqual(await p.evaluate(() => [window.warnedWhileRemoving, window.wouldWarn()]), [true, false]);
        assert(await p.locator("#apple-follow-up").isHidden());
        assert(await p.locator("#newer-account").isHidden());
        console.log("Google two stores, explicit confirmation, fresh bearer, cleanup, layouts passed");
        mode = "fail";
        await p.reload();
        await apple.click();
        await p.getByText(/couldn’t check whether you have Supporter/).waitFor();
        await confirm();
        await p.locator("#completion-panel").waitFor();
        assert.deepEqual(await p.evaluate(() => events), ["revoke", "remove"]);
        console.log("Apple after failed read passed");
        calls.length = 0;
        mode = "missing-module";
        await p.reload();
        await get.click();
        await p.getByText(/couldn’t check whether you have Supporter/).waitFor();
        await confirm();
        await p.locator("#completion-panel").waitFor();
        assert.deepEqual(calls, [["DELETE", "/v1/account"]]);
        console.log("missing billing module still permits confirmed deletion");
        calls.length = 0;
        mode = "both";
        await p.reload();
        await p.evaluate(() => (window.isNew = true));
        await get.click();
        await p.getByText(/No MahjongLeh account is linked.*already deleted the account that was linked to it/).waitFor();
        assert.deepEqual(calls, []);
        assert.deepEqual(await p.evaluate(() => events), ["remove"]);
        console.log("unlinked provider skipped both endpoints");
        // The empty account stays, so its card closes. Keyboard focus must move to the message.
        await p.reload();
        await p.evaluate(() => { window.isNew = true; window.failDelete = true; });
        await get.focus();
        await p.keyboard.press("Enter");
        await p.getByText(/empty account that we could not remove/).waitFor();
        assert(await get.isHidden());
        assert.equal(await p.evaluate(() => document.activeElement.id), "status");
        calls.length = 0;
        // A different account cannot show that an unfinished deletion worked.
        await p.reload();
        await p.evaluate(() => { window.recent = true; });
        await get.click();
        await p.getByText(/Google Play last reported/).waitFor();
        assert(await p.locator("#recent-account").isVisible());
        code = 500;
        await confirm();
        await p.getByText(/backend-rejected-500/).waitFor();
        assert(await p.locator("#recent-account").isHidden());
        assert.equal((await p.locator("#use-different-account").textContent()).trim(), "Sign in again");
        await p.locator("#use-different-account").click();
        await p.evaluate(() => { window.replaced = "g2"; });
        await get.click();
        await p.getByText(/can’t confirm yet that your account was deleted.*sign in again with the original one/).waitFor();
        assert.doesNotMatch(await p.locator("#status").innerText(), /gone/);
        code = 204;
        await p.evaluate(() => { window.replaced = null; });
        await get.click();
        await p.locator("#confirmation-panel").waitFor();
        assert(await p.locator("#recent-account").isHidden());
        await confirm();
        await p.locator("#completion-panel").waitFor();
        assert.deepEqual(calls.splice(0), [
            ["GET", "/v1/account/membership"], ["DELETE", "/v1/account"], ["DELETE", "/v1/account"],
        ]);
        console.log("a different account never reports an unfinished deletion as done");
        await p.reload();
        await get.click();
        await p.getByText(/Google Play last reported/).waitFor();
        await p.evaluate(() => window.failDelete = true);
        await confirm();
        await p.getByText(/Sign in again with the same account and retry/).waitFor();
        await p.evaluate(() => { window.replaced = "g2"; window.failDelete = false; });
        await get.click();
        await p.getByText(/We removed the empty account created by this sign-in/).waitFor();
        assert(await get.isVisible());
        assert(await p.locator("#confirmation-panel").isHidden());
        await p.evaluate(() => window.replaced = null);
        await get.click();
        await p.locator("#confirmation-panel").waitFor();
        await confirm();
        await p.locator("#completion-panel").waitFor();
        assert.deepEqual(calls.splice(0), [
            ["GET", "/v1/account/membership"], ["DELETE","/v1/account"], ["DELETE","/v1/account"],
        ]);
        console.log("confirmed empty-account cleanup preserved original removal retry");
        await p.reload();
        await get.click();
        await p.getByText(/Google Play last reported/).waitFor();
        await p.evaluate(() => window.failDelete = true);
        await confirm();
        await p.getByText(/Sign in again with the same account and retry/).waitFor();
        await p.evaluate(() => { window.replaced = "g1"; window.failDelete = false; });
        await get.click();
        await p.locator("#completion-panel").waitFor();
        assert.match(await p.locator("#status").innerText(), /^Account deletion completed\.$/);
        for (const newer of [false, true]) {
            await p.reload();
            await get.click();
            await p.getByText(/Google Play last reported/).waitFor();
            await p.evaluate(() => window.failDelete = true);
            await confirm();
            await p.getByText(/Sign in again with the same account and retry/).waitFor();
            await p.evaluate(() => { window.failSignIn = "auth/network-request-failed"; });
            await get.click();
            await p.getByText(/try again here. Reload this page only if/).waitFor();
            // Removing the replacement still fails, so the page must say it remains.
            await p.evaluate(value => { window.failSignIn = null; window.replaced = "g1"; window.failDelete = value; }, newer);
            await get.click();
            await p.locator("#completion-panel").waitFor();
            assert.equal(await p.locator("#newer-account").isVisible(), newer);
        }
        calls.length = 0;
        for (const [status, text, again] of [
            [403, /Error code: workflow\/backend-rejected-403\.$/, false],
            [500, /Error code: workflow\/backend-rejected-500\. To retry, tick the box and type DELETE again\.$/, true],
        ]) {
            await p.reload();
            await get.click();
            await p.getByText(/Google Play last reported/).waitFor();
            code = status;
            await confirm();
            await p.getByText(text).waitFor();
            assert.equal(/tick the box/.test(await p.locator("#status").innerText()), again);
            assert.equal(await p.locator("#acknowledge-consequences").isChecked(), false);
            assert.equal(await p.evaluate(() => window.wouldWarn()), false);
        }
        code = 204;
        await p.reload();
        await get.click();
        await p.getByText(/Google Play last reported/).waitFor();
        await p.evaluate(() => window.failToken = true);
        await confirm();
        await p.getByText(/^We could not reach the sign-in service\. Check your connection\. To retry/).waitFor();
        // The page checks billing again. Let that finish before counting new requests.
        await p.getByText(/Google Play last reported/).waitFor();
        console.log("failed requests say how to retry and carry a support code");
        calls.length = 0;
        console.log("a lost removal reply is confirmed by the replaced identity");
        await p.reload();
        await p.evaluate(() => {
            const now = performance.now.bind(performance);
            window.elapsed = 0;
            performance.now = () => now() + window.elapsed;
        });
        await get.click();
        await p.getByText(/Google Play last reported/).waitFor();
        code = 429;
        await confirm();
        await p.getByText(/Too many attempts/).waitFor();
        await p.getByText(/Google Play last reported/).waitFor();
        const button = p.locator("#delete-account");
        assert.match(await button.textContent(), /Retry in [5-6]\ds/);
        assert(await p.locator("#acknowledge-consequences").isChecked());
        assert.equal(await p.locator("#delete-phrase").inputValue(), "DELETE");
        assert(await button.isDisabled());
        assert.equal(await p.evaluate(() => document.activeElement.id), "confirmation-title");
        await button.evaluate(el => el.click());
        await p.evaluate(() => window.elapsed = 61000);
        await p.waitForFunction(() => !document.querySelector("#delete-account").disabled);
        assert.match(await p.locator("#status").innerText(), /You can press the delete button again now\.$/);
        assert.deepEqual(calls.splice(0), [
            ["GET","/v1/account/membership"], ["DELETE","/v1/account"], ["GET","/v1/account/membership"],
        ]);
        assert.equal(await p.locator("#delete-phrase").inputValue(), "DELETE");
        assert.equal((await button.textContent()).trim(), "Permanently delete account");
        console.log("429 countdown preserved consent and did not issue extra requests");
        // Without consent the button stays disabled, so the page must not offer it.
        await p.reload();
        await p.evaluate(() => {
            const now = performance.now.bind(performance);
            window.elapsed = 0;
            performance.now = () => now() + window.elapsed;
        });
        await get.click();
        await p.getByText(/Google Play last reported/).waitFor();
        await confirm();
        await p.getByText(/Too many attempts/).waitFor();
        await p.getByText(/Google Play last reported/).waitFor();
        await p.locator("#acknowledge-consequences").uncheck();
        await p.evaluate(() => window.elapsed = 61000);
        await p.waitForFunction(() => !document.querySelector("#delete-account").textContent.includes("Retry"));
        assert(await button.isDisabled());
        assert.match(await p.locator("#status").innerText(), /Too many attempts/);
        calls.length = 0;
        code = 204;
        const first = deferRead();
        await p.reload();
        await get.click();
        await p.locator("#use-different-account").waitFor();
        await bounded(first.entered.promise);
        await p.locator("#use-different-account").click();
        mode = "fail";
        await apple.click();
        await p.getByText(/couldn’t check whether you have Supporter/).waitFor();
        first.released.resolve();
        await bounded(first.settled.promise);
        assert.match(await status.innerText(), /couldn’t check/);
        console.log("late reply after switch discarded");
        const second = deferRead();
        await p.reload();
        await get.click();
        await bounded(second.entered.promise);
        code = 503;
        await confirm();
        await p.getByText(/Some deletion steps/).waitFor();
        assert.deepEqual(await p.evaluate(() => events), []);
        second.released.resolve();
        await bounded(second.settled.promise);
        assert.equal(await status.isVisible(), false);
        assert.deepEqual(errors, []);
        console.log("slow read did not block deletion, server failure stopped cleanup");
    } finally {
        await browser.close();
    }
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
