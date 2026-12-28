import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
    DeletionWorkflowError,
    confirmsDeletion,
    createDeletionWorkflow,
    describeAccountAge,
    deletionEndpointFor,
    diagnosticCodeFor,
    recentLogin,
    fetchWithTimeout,
} from "../js/account-deletion-controller.mjs";

function fixture(overrides = {}) {
    const calls = [];
    const user = { uid: "opaque-test-user" };
    const dependencies = {
        async signIn(provider) {
            calls.push(`sign-in:${provider}`);
            return { accountStatus: "existing", user, appleAccessToken: "apple-token" };
        },
        async discardNewAccount() {
            calls.push("discard-new");
            return { appleRevocationPending: false };
        },
        isCurrentUser(candidate) { return candidate === user; },
        async getFreshIDToken() {
            calls.push("fresh-token");
            return "firebase-token";
        },
        async prepareDeletion(token) {
            assert.equal(token, "firebase-token");
            calls.push("prepare");
            return { status: 204 };
        },
        async revokeAppleAccessToken() {
            calls.push("revoke-apple");
        },
        async deleteFirebaseUser(receivedUser) {
            assert.equal(receivedUser, user);
            calls.push("delete-firebase");
        },
        async signOut() {
            calls.push("sign-out");
        },
        ...overrides,
    };
    return { calls, user, workflow: createDeletionWorkflow(dependencies) };
}

test("endpoint selection permits only canonical production", () => {
    assert.equal(
        deletionEndpointFor(new URL("https://playleh.com/account-deletion.html")),
        "https://mahjong-go.playleh.com/v1/account",
    );
    assert.equal(
        deletionEndpointFor(new URL("http://127.0.0.1:8081/account-deletion.html")),
        null,
    );
    assert.equal(
        deletionEndpointFor(new URL("http://localhost:8081/account-deletion.html")),
        null,
    );
    assert.equal(deletionEndpointFor(new URL("http://[::1]:8081/account-deletion.html")), null);
    assert.equal(deletionEndpointFor(new URL("https://preview.playleh.com")), null);
    assert.equal(deletionEndpointFor(new URL("https://playleh.com.evil.example")), null);
    assert.equal(deletionEndpointFor(new URL("http://playleh.com")), null);
});

test("static CSP excludes loopback endpoints", () => {
    const page = readFileSync(new URL("../account-deletion.html", import.meta.url), "utf8");
    assert.doesNotMatch(page, /connect-src[^"]*http:\/\/127\.0\.0\.1:8080/);
    assert.doesNotMatch(page, /connect-src[^"]*http:\/\/localhost:8080/);
    assert.doesNotMatch(page, /\[::1\]/);
});

test("portable request timeout aborts fetch and returns a stable workflow error", async () => {
    let abortCalled = false;
    let scheduledDelay = null;
    let clearTimerArgument = null;
    let rejectFetch;
    const fakeSignal = { aborted: false };
    class FakeAbortController {
        signal = fakeSignal;

        abort() {
            abortCalled = true;
            fakeSignal.aborted = true;
            rejectFetch(new Error("browser-specific abort text with user@example.com"));
        }
    }
    const fetchPromise = fetchWithTimeout(
        (_input, init) => {
            assert.equal(init.signal, fakeSignal);
            return new Promise((_resolve, reject) => {
                rejectFetch = reject;
            });
        },
        "http://127.0.0.1:8080/v1/account",
        { method: "DELETE" },
        30_000,
        {
            AbortController: FakeAbortController,
            setTimeout(callback, delay) {
                scheduledDelay = delay;
                queueMicrotask(callback);
                return 42;
            },
            clearTimeout(timerID) {
                clearTimerArgument = timerID;
            },
        },
    );

    await assert.rejects(
        fetchPromise,
        (error) => error instanceof DeletionWorkflowError
            && error.code === "request-timeout"
            && !error.message.includes("user@example.com"),
    );
    assert.equal(scheduledDelay, 30_000);
    assert.equal(abortCalled, true);
    assert.equal(clearTimerArgument, 42);
});

test("portable request timeout clears its timer after a successful response", async () => {
    let passedSignal = null;
    let clearedTimerID = null;
    const response = { status: 204 };

    const actual = await fetchWithTimeout(
        async (_input, init) => {
            passedSignal = init.signal;
            return response;
        },
        "https://mahjong-go.playleh.com/v1/account",
        { method: "DELETE" },
        123,
        {
            AbortController,
            setTimeout() {
                return 7;
            },
            clearTimeout(timerID) {
                clearedTimerID = timerID;
            },
        },
    );

    assert.equal(actual, response);
    assert.ok(passedSignal);
    assert.equal(clearedTimerID, 7);
});

test("diagnostics expose only stable codes and never provider messages or identifiers", () => {
    assert.equal(diagnosticCodeFor({
        code: "auth/network-request-failed",
        message: "UID abc123 belongs to user@example.com",
        customData: { message: "token secret-token" },
    }), "auth/network-request-failed");
    assert.equal(diagnosticCodeFor(new DeletionWorkflowError("backend-rejected")), "workflow/backend-rejected");
    assert.equal(diagnosticCodeFor({
        code: "auth/user@example.com",
        name: "FirebaseError",
        message: "secret-token",
    }), "FirebaseError");
    assert.equal(diagnosticCodeFor({
        code: "user@example.com",
        name: "not safe either",
        message: "secret-token",
    }), "unknown");
});

test("Google deletion verifies backend before deleting Firebase", async () => {
    const subject = fixture();
    assert.deepEqual(await subject.workflow.signIn("google"), { kind: "ready", provider: "google" });
    assert.equal(subject.workflow.hasVerifiedSession, true);
    assert.deepEqual(await subject.workflow.deleteAccount(), {
        kind: "deleted",
        appleRevocationPending: false,
    });
    assert.deepEqual(subject.calls, [
        "sign-in:google",
        "fresh-token",
        "prepare",
        "delete-firebase",
        "sign-out",
    ]);
    assert.equal(subject.workflow.hasVerifiedSession, false);
});

test("Apple revocation happens after backend preparation and before Firebase deletion", async () => {
    const subject = fixture();
    await subject.workflow.signIn("apple");
    assert.deepEqual(await subject.workflow.deleteAccount(), {
        kind: "deleted",
        appleRevocationPending: false,
    });
    assert.deepEqual(subject.calls, [
        "sign-in:apple",
        "fresh-token",
        "prepare",
        "revoke-apple",
        "delete-firebase",
        "sign-out",
    ]);
});

test("Apple revocation failure is disclosed but does not strand Firebase deletion", async () => {
    const subject = fixture({
        async revokeAppleAccessToken() {
            subject.calls.push("revoke-apple");
            throw new Error("provider unavailable");
        },
    });
    await subject.workflow.signIn("apple");
    assert.deepEqual(await subject.workflow.deleteAccount(), {
        kind: "deleted",
        appleRevocationPending: true,
    });
    assert.deepEqual(subject.calls.slice(-3), ["revoke-apple", "delete-firebase", "sign-out"]);
});

test("missing Apple access token requires manual follow-up", async () => {
    const subject = fixture({
        async signIn(provider) {
            subject.calls.push(`sign-in:${provider}`);
            return { accountStatus: "existing", user: subject.user, appleAccessToken: null };
        },
    });
    await subject.workflow.signIn("apple");
    const result = await subject.workflow.deleteAccount();
    assert.equal(result.appleRevocationPending, true);
    assert.equal(subject.calls.includes("revoke-apple"), false);
});

test("wrong provider new account is discarded and never reaches backend", async () => {
    const subject = fixture({
        async signIn(provider) {
            subject.calls.push(`sign-in:${provider}`);
            return { accountStatus: "new", user: subject.user };
        },
    });
    assert.deepEqual(await subject.workflow.signIn("google"), {
        kind: "account-not-found",
        appleRevocationPending: false,
    });
    assert.deepEqual(subject.calls, ["sign-in:google", "discard-new"]);
    assert.equal(subject.workflow.hasVerifiedSession, false);
    await assert.rejects(
        subject.workflow.deleteAccount(),
        (error) => error instanceof DeletionWorkflowError && error.code === "sign-in-required",
    );
});

test("wrong Apple account reports incomplete provider revocation without touching backend", async () => {
    const subject = fixture({
        async signIn(provider) {
            subject.calls.push(`sign-in:${provider}`);
            return {
                accountStatus: "new",
                user: subject.user,
                appleAccessToken: "new-apple-token",
            };
        },
        async discardNewAccount() {
            subject.calls.push("discard-new");
            return { appleRevocationPending: true };
        },
    });
    assert.deepEqual(await subject.workflow.signIn("apple"), {
        kind: "account-not-found",
        appleRevocationPending: true,
    });
    assert.deepEqual(subject.calls, ["sign-in:apple", "discard-new"]);
    assert.equal(subject.workflow.hasVerifiedSession, false);
});

test("failed wrong-account cleanup never proceeds or reports the intended account deleted", async () => {
    const subject = fixture({
        async signIn(provider) {
            subject.calls.push(`sign-in:${provider}`);
            return { accountStatus: "new", user: subject.user };
        },
        async discardNewAccount() {
            subject.calls.push("discard-new");
            throw new Error("Firebase unavailable");
        },
    });
    await assert.rejects(
        subject.workflow.signIn("google"),
        (error) => error instanceof DeletionWorkflowError
            && error.code === "new-account-cleanup-failed",
    );
    assert.deepEqual(subject.calls, ["sign-in:google", "discard-new", "sign-out"]);
    assert.equal(subject.workflow.hasVerifiedSession, false);
});

test("failed wrong Apple cleanup preserves manual revocation guidance", async () => {
    const subject = fixture({
        async signIn(provider) {
            subject.calls.push(`sign-in:${provider}`);
            return { accountStatus: "new", user: subject.user, appleAccessToken: "apple-token" };
        },
        async discardNewAccount() {
            subject.calls.push("discard-new");
            throw new DeletionWorkflowError("new-account-cleanup-failed", {
                appleRevocationPending: true,
            });
        },
    });
    await assert.rejects(
        subject.workflow.signIn("apple"),
        (error) => error instanceof DeletionWorkflowError
            && error.code === "new-account-cleanup-failed"
            && error.appleRevocationPending,
    );
    assert.deepEqual(subject.calls, ["sign-in:apple", "discard-new", "sign-out"]);
});

test("unknown account status fails closed and clears Firebase sign-in", async () => {
    const subject = fixture({
        async signIn(provider) {
            subject.calls.push(`sign-in:${provider}`);
            return { accountStatus: "unknown", user: subject.user };
        },
    });
    await assert.rejects(
        subject.workflow.signIn("google"),
        (error) => error instanceof DeletionWorkflowError && error.code === "account-status-unknown",
    );
    assert.deepEqual(subject.calls, ["sign-in:google", "sign-out"]);
    assert.equal(subject.workflow.hasVerifiedSession, false);
});

test("backend rejection never revokes provider or deletes Firebase account", async () => {
    const subject = fixture({
        async prepareDeletion() {
            subject.calls.push("prepare");
            return { status: 503 };
        },
    });
    await subject.workflow.signIn("apple");
    await assert.rejects(
        subject.workflow.deleteAccount(),
        (error) => error instanceof DeletionWorkflowError
            && error.code === "backend-rejected"
            && error.status === 503,
    );
    assert.deepEqual(subject.calls, ["sign-in:apple", "fresh-token", "prepare"]);
    assert.equal(subject.workflow.hasVerifiedSession, true);
});

test("Firebase deletion failure is partial, never reported as complete, and requires a fresh sign-in", async () => {
    const subject = fixture({
        async deleteFirebaseUser() {
            subject.calls.push("delete-firebase");
            throw new Error("Firebase unavailable");
        },
    });
    await subject.workflow.signIn("google");
    await assert.rejects(
        subject.workflow.deleteAccount(),
        (error) => error instanceof DeletionWorkflowError
            && error.code === "firebase-delete-failed"
            && error.preparationCompleted,
    );
    assert.deepEqual(subject.calls, [
        "sign-in:google",
        "fresh-token",
        "prepare",
        "delete-firebase",
        "sign-out",
    ]);
    assert.equal(subject.workflow.hasVerifiedSession, false);
});

test("concurrent operations are rejected without starting a second provider flow", async () => {
    let releaseSignIn;
    const subject = fixture({
        signIn(provider) {
            subject.calls.push(`sign-in:${provider}`);
            return new Promise((resolve) => {
                releaseSignIn = () => resolve({
                    accountStatus: "existing",
                    user: subject.user,
                    appleAccessToken: null,
                });
            });
        },
    });
    const first = subject.workflow.signIn("google");
    await assert.rejects(
        subject.workflow.signIn("apple"),
        (error) => error instanceof DeletionWorkflowError && error.code === "operation-in-progress",
    );
    releaseSignIn();
    await first;
    assert.deepEqual(subject.calls, ["sign-in:google"]);
});

test("a changed account invalidates the verified session before any further step", async () => {
    for (const boundary of ["token", "request", "revoke"]) {
        let current = true;
        const subject = fixture({
            isCurrentUser(user) { return user === subject.user && current; },
            async getFreshIDToken() {
                if (boundary === "token") current = false;
                return "fresh";
            },
            async prepareDeletion() {
                subject.calls.push("prepare");
                if (boundary === "request") current = false;
                return { status: 204 };
            },
            async revokeAppleAccessToken() {
                subject.calls.push("revoke");
                current = false;
            },
        });
        await subject.workflow.signIn("apple");
        await assert.rejects(subject.workflow.deleteAccount(),
            error => error.code === "session-changed" &&
                error.preparationCompleted === (boundary !== "token"));
        assert.equal(subject.workflow.hasVerifiedSession, false);
        assert.equal(subject.calls.includes("delete-firebase"), false);
        assert.equal(subject.calls.includes("prepare"), boundary !== "token");
        assert.equal(subject.calls.includes("revoke"), boundary === "revoke");
        assert.equal(subject.calls.at(-1), "sign-out");
    }
});

test("a throttled account cannot immediately repeat a request, then can retry", async () => {
    let now = 0;
    let attempts = 0;
    const subject = fixture({
        now: () => now,
        async prepareDeletion() {
            attempts++;
            if (attempts === 1) return new Response(null, { status: 429, headers: { "Retry-After": "3" } });
            return { status: 204 };
        },
    });
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), error =>
        error.status === 429 && error.retryAfterSeconds === 3);
    now = 2999;
    await assert.rejects(subject.workflow.deleteAccount(), error =>
        error.status === 429 && error.retryAfterSeconds === 1);
    assert.equal(attempts, 1);
    now = 3000;
    assert.equal((await subject.workflow.deleteAccount()).kind, "deleted");
    assert.equal(attempts, 2);
});

test("Google sign-in with Apple also linked reports the manual Apple step", async () => {
    const subject = fixture({
        async signIn() {
            return { user: subject.user, accountStatus: "existing", appleLinked: true };
        },
    });
    await subject.workflow.signIn("google");
    const result = await subject.workflow.deleteAccount();
    assert.equal(result.appleRevocationPending, true);
    assert.equal(subject.calls.includes("revoke-apple"), false);
    assert.deepEqual(subject.calls, ["fresh-token", "prepare", "delete-firebase", "sign-out"]);
});

test("uncertain requests never report that server data is unchanged", async () => {
    const text = readFileSync(new URL("../js/account-deletion.mjs", import.meta.url), "utf8");
    assert.doesNotMatch(text, /Nothing was deleted|Your account was not deleted/);
});

test("the dedicated web registration and script-free guest instructions stay available", () => {
    const bootstrap = readFileSync(new URL("../js/account-deletion-bootstrap.mjs", import.meta.url), "utf8");
    const page = readFileSync(new URL("../account-deletion.html", import.meta.url), "utf8");
    assert.match(bootstrap, /projectId: "mahjongleh-433ce"/);
    assert.match(bootstrap, /appId: "1:822092511461:web:809906a12d0877cceabc0c"/);
    // Email deletion is only for accounts that continued with Apple or Google.
    const privacy = readFileSync(new URL("../privacy-policy.html", import.meta.url), "utf8");
    assert.match(page, /continued with an Apple or Google account in MahjongLeh and can’t delete it here/);
    assert.match(page, /can’t find or delete a guest account by email/);
    assert.match(privacy, /continued with an Apple or Google account in MahjongLeh and cannot use that page.*contact@playleh\.com/);
    assert.match(privacy, /only for accounts that continued with Apple or Google.*cannot find or delete a guest account by email/);
    // Signing in can trigger cleanup of a newly created empty account before confirmation.
    assert.doesNotMatch(page, /Nothing is deleted until/i);
    assert.match(page, /We won’t delete an existing MahjongLeh account until you review and confirm/);
    for (const text of [page, privacy]) {
        assert.match(text, /empty (?:MahjongLeh )?account\. .*remove that new account automatically/);
        assert.match(text, /used Apple for that new account, we’ll also try to disconnect MahjongLeh/);
        assert.match(text, /Signing in here (?:won’t|does not) link or delete (?:your|a) guest account/);
    }
    assert.match(privacy, /If you see the option in the app, you can link your guest account/);
    // The request targets the coded account ID, never the fallback device ID.
    const analytics = privacy.split('id="analytics">')[1].split("<h3")[0].replace(/\s+/g, " ");
    assert.match(analytics, /When Analytics is enabled, the ID .*depends on your app version/);
    assert.match(analytics, /Older versions use a player ID for that device, even if you have an account/);
    assert.match(analytics, /versions that support account-based Analytics.*one-way coded form of your account ID if you have a guest or linked account/);
    assert.match(analytics, /Without an account, the app uses a player ID for that device/);
    assert.match(analytics, /ask Google to delete Analytics data recorded under the coded account ID/);
    assert.match(analytics, /does not cover data recorded without an account, data from older app versions that used a different ID, or data sent after the request/);
    assert.match(analytics, /may also record Supporter purchases, including the plan, price and currency/);
    const terms = readFileSync(new URL("../terms-of-service.html", import.meta.url), "utf8").replace(/\s+/g, " ");
    assert.match(terms, /id="updated-at">Terms version 2\.1</);
    assert.match(terms, /renews automatically.*until you cancel/);
    assert.match(terms, /Deleting your account does not cancel billing/);
    assert.match(terms, /does not automatically refund a payment/);
    for (const url of ["https://apps.apple.com/account/subscriptions", "https://play.google.com/store/account/subscriptions?package=com.playleh.mahjongleh"]) {
        for (const text of [page, terms]) assert(text.includes('href="' + url + '"'), url);
    }
    // The page and the policy must list the same deleted data and say that Supporter is lost.
    for (const text of [page, privacy].map(value => value.replace(/\s+/g, " "))) {
        for (const item of ["display name", "ranked scores", "hand records", "leaderboard entries", "online achievement records", "support reports"]) {
            assert(text.includes(item), item);
        }
        assert.match(text, /lose (?:it|Supporter) on (?:this|that) account, even if you have paid time left/);
    }
    assert.doesNotMatch(page, /request by email|deletion%20request/i);
    assert.match(page, /mailto:contact@playleh.com/);
    assert.match(page, /main menu.*Options.*About &amp; privacy.*Delete account/);
    assert.doesNotMatch(page, /googletagmanager|analytics\.js|doubleclick|firebasejs[^"]+\.js"/);
});

test("a rejected refresh or deletion checks the session even on the failure path", async () => {
    for (const step of ["refresh", "request", "late-503"]) {
        let current = true;
        const subject = fixture({
            isCurrentUser() { return current; },
            async getFreshIDToken() {
                if (step !== "refresh") return "synthetic";
                current = false;
                throw new Error("refresh failed");
            },
            async prepareDeletion() {
                current = false;
                if (step === "request") throw new Error("connection lost");
                return new Response(null, { status: 503, headers: { "Retry-After": "7" } });
            },
        });
        await subject.workflow.signIn("google");
        await assert.rejects(subject.workflow.deleteAccount(), error => {
            if (step === "request") return error.code === "preparation-unknown";
            if (step === "late-503") return error.status === 503 && error.retryAfterSeconds === 7;
            return error.code === "session-changed";
        });
        assert.equal(subject.workflow.hasVerifiedSession, false);
        assert.deepEqual(subject.calls, ["sign-in:google", "sign-out"]);
    }
});

test("a failed or uncertain deletion belongs to the initiating account after reauthentication", async () => {
    for (const step of ["request", "late-503", "Firebase"]) {
        let now = 0;
        let uid = "A";
        let attempt = 0;
        const subject = fixture({
            now: () => now,
            isCurrentUser(user) { return user.uid === uid; },
            async signIn() { return { user: { uid }, accountStatus: "existing" }; },
            async prepareDeletion() {
                if (++attempt === 1 && step === "late-503") {
                    return new Response(null, { status: 503, headers: { "Retry-After": "10" } });
                }
                if (attempt === 1 && step === "request") throw new Error("connection lost");
                return { status: 204 };
            },
            async deleteFirebaseUser(user) {
                assert.equal(user.uid, "A");
                if (attempt === 1) throw new Error("Firebase unavailable");
            },
        });
        await subject.workflow.signIn("google");
        await assert.rejects(subject.workflow.deleteAccount());
        await subject.workflow.reset();
        uid = "B";
        await assert.rejects(subject.workflow.signIn("google"), error => error.code === "different-account");
        assert.equal(subject.workflow.hasVerifiedSession, false);
        uid = "A";
        await subject.workflow.signIn("google");
        if (step === "late-503") {
            now = 2000;
            await assert.rejects(subject.workflow.deleteAccount(),
                error => error.status === 503 && error.retryAfterSeconds === 8);
        }
        assert.equal(attempt, 1);
        now = 11000;
        assert.equal((await subject.workflow.deleteAccount()).kind, "deleted");
        uid = "B";
        assert.equal((await subject.workflow.signIn("google")).kind, "ready");
    }
});

test("a reset does not remove the per-account cooldown or impose it on a different account", async () => {
    let uid = "A";
    const subject = fixture({
        now: () => 1000,
        isCurrentUser(user) { return user.uid === uid; },
        async signIn() { return { user: { uid }, accountStatus: "existing" }; },
        async prepareDeletion() {
            return uid === "A" ? new Response(null, { status: 429 }) : { status: 204 };
        },
        async deleteFirebaseUser(user) { assert.equal(user.uid, "B"); },
    });
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), error => error.status === 429);
    await subject.workflow.reset();
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), error => error.retryAfterSeconds === 3);
    assert.equal(subject.calls.filter(c => c === "fresh-token").length, 1);
    uid = "B";
    await subject.workflow.signIn("google");
    assert.equal((await subject.workflow.deleteAccount()).kind, "deleted");
});

test("bootstrap loads the provider module only on a configured, eligible page", async () => {
    const { runInNewContext } = await import("node:vm");
    const source = readFileSync(new URL("../js/account-deletion-bootstrap.mjs", import.meta.url), "utf8");
    // Without VM module flags Node can reject import() before calling a loader hook.
    // Intercept at the call site and verify the observer on the enabled path too.
    const observed = source.replace(/\bimport\s*\(/g, "loadModule(");
    async function run(script, origin, embedded = false) {
        const calls = [];
        const page = {};
        runInNewContext(script, {
            window: { self: page, top: embedded ? {} : page, location: new URL(origin) },
            document: { querySelector: () => null },
            async loadModule(specifier) {
                calls.push(specifier);
                return { deletionEndpointFor, start() { calls.push("start"); } };
            },
        });
        await new Promise(resolve => setImmediate(resolve));
        return calls;
    }
    const controller = "./account-deletion-controller.mjs";
    assert.deepEqual(await run(observed, "http://localhost:8081"), [controller]);
    assert.deepEqual(await run(observed, "https://playleh.com", true), []);
    assert.deepEqual(await run(observed, "https://preview.playleh.com"), [controller]);
    assert.deepEqual(await run(observed, "https://playleh.com"), [controller, "./account-deletion.mjs", "start"]);
});

test("provider requests can identify the origin while deletion suppresses the referrer", () => {
    const html = readFileSync(new URL("../account-deletion.html", import.meta.url), "utf8");
    const adapter = readFileSync(new URL("../js/account-deletion.mjs", import.meta.url), "utf8");
    assert.match(html, /<meta name="referrer" content="strict-origin">/);
    const request = adapter.slice(adapter.indexOf("async prepareDeletion("), adapter.indexOf("async revokeAppleAccessToken("));
    assert.match(request, /method: "DELETE".*referrerPolicy: "no-referrer"/s);
});

for (const file of ["index.html", "privacy-policy.html", "terms-of-service.html"]) {
    test(`${file} provides a deletion route without a script-dependent overlay`, () => {
        const html = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
        assert.match(html, /href="(?:https:\/\/playleh\.com\/)?account-deletion\.html"/);
        if (file === "index.html") {
            const navigation = html.slice(html.indexOf("<footer>"), html.indexOf("account-deletion.html"));
            assert.doesNotMatch(navigation, /class="[^"]*\bwow\b/);
        } else {
            assert.match(html, /ranked guest account.*main menu.*Options.*About &amp; privacy.*Delete account/);
        }
        assert.equal(html.match(/class="[^"]*\bpreloader\b[^"]*"/)?.[0], undefined);
        if (file === "privacy-policy.html") {
            const deletion = readFileSync(new URL("../account-deletion.html", import.meta.url), "utf8");
            assert.match(deletion, /href="privacy-policy\.html#deletion"/);
            assert.match(html, /id="deletion"/);
        }
        if (file === "terms-of-service.html") {
            assert.match(html, /deleting linked accounts.*Supporter renewals, cancellation and refunds/);
            const version = readFileSync(new URL("../terms-of-service-version.txt", import.meta.url), "utf8").trim();
            assert.equal(version, "2.1");
            assert(html.includes(`id="about" data-terms-version="${version}"`));
            assert(html.includes(`<p id="updated-at">Terms version ${version}</p>`));
        }
    });
}

function lostDeletionResponse({ appleLinked = false, cleanupFails = false, cleanupNeedsApple = false } = {}) {
    const original = { uid: "original" };
    const other = { uid: "unrelated" };
    const empty = { uid: "new-empty" };
    let current = original;
    const subject = fixture({
        isCurrentUser(user) { return user === current; },
        async signIn(provider) {
            subject.calls.push(`sign-in:${provider}:${current.uid}`);
            return {
                user: current,
                accountStatus: current === empty ? "new" : "existing",
                appleLinked: current === original && appleLinked,
            };
        },
        async deleteFirebaseUser(user) {
            subject.calls.push(`delete:${user.uid}`);
            throw new Error("response lost after deletion");
        },
        async discardNewAccount(candidate) {
            subject.calls.push(`discard:${candidate.user.uid}`);
            if (cleanupFails) {
                throw new DeletionWorkflowError("new-account-cleanup-failed", {
                    appleRevocationPending: cleanupNeedsApple,
                });
            }
            return { appleRevocationPending: cleanupNeedsApple };
        },
    });
    return {
        ...subject,
        async start() {
            await subject.workflow.signIn("google");
            await assert.rejects(subject.workflow.deleteAccount(), error =>
                error.code === "firebase-delete-failed" && error.preparationCompleted
                && error.appleRevocationPending === appleLinked);
            await subject.workflow.reset();
        },
        retryNew() { current = empty; return subject.workflow.signIn("google"); },
        retryOther() { current = other; return subject.workflow.signIn("google"); },
    };
}

test("a new user on retry after 204 and a lost Firebase response leaves deletion uncertain", async () => {
    for (const appleLinked of [false, true]) {
        const subject = lostDeletionResponse({ appleLinked });
        await subject.start();
        assert.deepEqual(await subject.retryNew(), {
            kind: "recovery-uncertain",
            appleRevocationPending: appleLinked,
        });
        assert.equal(subject.workflow.hasVerifiedSession, false);
        assert.equal(subject.workflow.recoveryPending, true);
        await assert.rejects(subject.workflow.deleteAccount(), { code: "sign-in-required" });
        await assert.rejects(subject.retryOther(), { code: "different-account" });
        await assert.rejects(subject.workflow.deleteAccount(), { code: "sign-in-required" });
        assert.deepEqual(subject.calls, [
            "sign-in:google:original", "fresh-token", "prepare", "delete:original", "sign-out",
            "sign-out", "sign-in:google:new-empty", "discard:new-empty", "sign-in:google:unrelated", "sign-out",
        ]);
    }
});

test("an unrelated existing user cannot clear the original Apple follow-up during recovery", async () => {
    const subject = lostDeletionResponse({ appleLinked: true });
    await subject.start();
    await assert.rejects(subject.retryOther(), { code: "different-account", appleRevocationPending: true });
    assert.equal(subject.workflow.hasVerifiedSession, false);
    assert.deepEqual(await subject.retryNew(), { kind: "recovery-uncertain", appleRevocationPending: true });
});

test("failed empty-user cleanup during recovery keeps Apple guidance from either account", async () => {
    for (const appleLinked of [true, false]) {
        const subject = lostDeletionResponse({ appleLinked, cleanupFails: true, cleanupNeedsApple: !appleLinked });
        await subject.start();
        await assert.rejects(subject.retryNew(), { code: "recovery-cleanup-failed", appleRevocationPending: true });
        assert.equal(subject.workflow.hasVerifiedSession, false);
        assert.equal(subject.workflow.recoveryPending, true);
        await assert.rejects(subject.workflow.deleteAccount(), { code: "sign-in-required" });
        assert.deepEqual(subject.calls, [
            "sign-in:google:original", "fresh-token", "prepare", "delete:original", "sign-out",
            "sign-out", "sign-in:google:new-empty", "discard:new-empty", "sign-out",
        ]);
    }
});

for (const status of ["new", "unknown"]) {
    test(`unresolved ${status} account status or cleanup blocks sign-in on retry`, async () => {
        let attempts = 0;
        const subject = fixture({
            async signIn() {
                return { user: subject.user, accountStatus: ++attempts === 1 ? status : "existing" };
            },
            async discardNewAccount() {
                throw new DeletionWorkflowError("new-account-cleanup-failed", { appleRevocationPending: true });
            },
        });
        const expected = status === "new"
            ? { code: "new-account-cleanup-failed", appleRevocationPending: true }
            : { code: "account-status-unknown" };
        await assert.rejects(subject.workflow.signIn("apple"), expected);
        await subject.workflow.reset();
        await assert.rejects(subject.workflow.signIn("google"), expected);
        await assert.rejects(subject.workflow.deleteAccount(), { code: "sign-in-required" });
        assert.equal(attempts, 1);
        assert.deepEqual(subject.calls, ["sign-out", "sign-out"]);
    });
}

test("losing the popup session cannot turn an unverified account into a deletion candidate", async () => {
    for (const accountStatus of ["new", "unknown"]) {
        let current = false;
        const subject = fixture({
            isCurrentUser() { return current; },
            async signIn() {
                return { user: subject.user, accountStatus: current ? "existing" : accountStatus };
            },
        });
        const code = accountStatus === "new" ? "new-account-cleanup-failed" : "account-status-unknown";
        await assert.rejects(subject.workflow.signIn("apple"), { code, appleRevocationPending: true });
        current = true;
        await assert.rejects(subject.workflow.signIn("apple"), { code });
        assert.deepEqual(subject.calls, ["sign-out"]);
    }
});

test("unknown account metadata on recovery retains the original Apple follow-up", async () => {
    let retry = false;
    const subject = fixture({
        async signIn() {
            return { user: subject.user, accountStatus: retry ? "unknown" : "existing", appleLinked: !retry };
        },
        async deleteFirebaseUser() { throw new Error("response lost"); },
    });
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), { code: "firebase-delete-failed" });
    retry = true;
    await assert.rejects(subject.workflow.signIn("google"), {
        code: "account-status-unknown", appleRevocationPending: true,
    });
    assert.equal(subject.workflow.recoveryPending, true);
    assert.equal(subject.workflow.hasVerifiedSession, false);
});

test("an interrupted sign-in creates no session and allows another attempt", async () => {
    for (const code of ["auth/popup-closed-by-user", "auth/cancelled-popup-request", "auth/network-request-failed", "auth/internal-error", undefined]) {
        let attempts = 0;
        const subject = fixture({
            async signIn() {
                if (++attempts === 1) throw Object.assign(new Error("lost provider result"), { code });
                return { user: subject.user, accountStatus: "existing" };
            },
        });
        await assert.rejects(subject.workflow.signIn("apple"), {
            code: "sign-in-interrupted", causeCode: code ?? null, appleRevocationPending: false,
        });
        assert.equal(subject.workflow.hasVerifiedSession, false);
        await assert.rejects(subject.workflow.deleteAccount(), { code: "sign-in-required" });
        assert.deepEqual(subject.calls, ["sign-out"]);
        assert.equal((await subject.workflow.signIn("apple")).kind, "ready");
        assert.equal(attempts, 2);
    }
});

test("a blocked or cancelled popup still allows sign-in", async () => {
    for (const code of ["auth/popup-blocked", "auth/user-cancelled"]) {
        let attempts = 0;
        const subject = fixture({
            async signIn() {
                if (++attempts === 1) throw Object.assign(new Error("no sign-in"), { code });
                return { user: subject.user, accountStatus: "existing" };
            },
        });
        await assert.rejects(subject.workflow.signIn("google"), { code });
        assert.equal((await subject.workflow.signIn("google")).kind, "ready");
        assert.equal(attempts, 2);
    }
});

test("only definite backend rejections allow switching accounts after a request", async () => {
    for (const status of [200, 202, 401, 403, 408, 429, 502]) {
        const subject = fixture({ async prepareDeletion() { return { status }; } });
        await subject.workflow.signIn("google");
        await assert.rejects(subject.workflow.deleteAccount(), { status });
        await subject.workflow.reset();
        assert.equal(subject.workflow.recoveryPending, ![401, 403, 429].includes(status), String(status));
        assert.equal(subject.calls.includes("delete-firebase"), false);
    }
});

test("a later rejection preserves recorded deletion and the Apple reminder until completion", async () => {
    let status = 204;
    let attempts = 0;
    const subject = fixture({
        async signIn() { return { user: subject.user, accountStatus: "existing", appleLinked: true }; },
        async prepareDeletion() { return { status }; },
        async deleteFirebaseUser() {
            if (++attempts === 1) throw new Error("lost response");
        },
    });
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), { code: "firebase-delete-failed" });
    await subject.workflow.signIn("google");
    status = 403;
    await assert.rejects(subject.workflow.deleteAccount(), { status });
    assert.equal(subject.workflow.preparationRecorded, true);
    assert.equal(subject.workflow.appleRevocationPending, true);
    status = 204;
    assert.deepEqual(await subject.workflow.deleteAccount(), { kind: "deleted", appleRevocationPending: true });
    assert.equal(subject.workflow.preparationRecorded, false);
    assert.equal(subject.workflow.appleRevocationPending, false);
});

test("Retry-After dates and padded seconds become monotonic cooldowns", async () => {
    for (const [status, value] of [[503, "Thu, 17 Dec 2026 09:01:00 GMT"], [429, "0060"]]) {
        let elapsed = 0;
        let attempts = 0;
        const subject = fixture({
            now: () => elapsed,
            wallNow: () => Date.UTC(2026, 11, 17, 9, 0, 0) + 10 * elapsed,
            async prepareDeletion() {
                if (++attempts === 1) return new Response(null, { status, headers: { "Retry-After": value } });
                return { status: 204 };
            },
        });
        await subject.workflow.signIn("google");
        await assert.rejects(subject.workflow.deleteAccount(), { status, retryAfterSeconds: 60 });
        elapsed = 10_000;
        await assert.rejects(subject.workflow.deleteAccount(), { status, retryAfterSeconds: 50 });
        assert.equal(attempts, 1);
        elapsed = 60_000;
        assert.equal((await subject.workflow.deleteAccount()).kind, "deleted");
        assert.equal(attempts, 2);
    }
});

test("fresh issuance does not extend the sign-in window", () => {
    const claims = { iat: 279, auth_time: 100 };
    assert.equal(recentLogin(claims, 999), true);
    for (const elapsed of [-1, 1000, NaN]) assert.equal(recentLogin(claims, elapsed), false);
    for (const auth_time of [99, 0, undefined, "100", 280]) {
        assert.equal(recentLogin({ ...claims, auth_time }, 0), false);
    }
});

test("stale sign-in sends nothing and does not tie the page to that account", async () => {
    let current;
    const owner = { uid: "original" }, other = { uid: "other" };
    const users = [owner, other];
    let stale = true;
    const subject = fixture({
        async signIn() { current = users.shift(); return { user: current, accountStatus: "existing" }; },
        isCurrentUser: u => u === current,
        async getFreshIDToken() {
            if (stale) throw new DeletionWorkflowError("login-stale");
            return "firebase-token";
        },
        async deleteFirebaseUser(user) { assert.equal(user, other); },
    });
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), { code: "login-stale" });
    await assert.rejects(subject.workflow.deleteAccount(), { code: "sign-in-required" });
    assert.equal(subject.workflow.recoveryPending, false);
    await subject.workflow.reset();
    assert.equal(subject.calls.includes("prepare"), false);
    stale = false;
    await subject.workflow.signIn("google");
    assert.equal((await subject.workflow.deleteAccount()).kind, "deleted");
});

test("cleanup of an unlinked account after 503 keeps the original retry available", async () => {
    const owner = {uid:"owner"}, empty = {uid:"unused"};
    let current = owner, time = 0;
    const subject = fixture({
        now: () => time,
        isCurrentUser: user => user === current,
        async signIn() { return { user: current, accountStatus: current === empty ? "new" : "existing" }; },
        async prepareDeletion() { return {status:time ? 204 : 503}; },
        async deleteFirebaseUser(user) { assert.equal(user, owner); },
    });
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), {status:503});
    await subject.workflow.reset();
    current = empty;
    assert.equal((await subject.workflow.signIn("google")).kind, "account-not-found");
    assert.equal(subject.workflow.recoveryPending, true);
    current = owner;
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), {status:503,retryAfterSeconds:3});
    time = 3001;
    assert.equal((await subject.workflow.deleteAccount()).kind, "deleted");
});

test("same owner returns after uncertain Firebase removal and a later 503 remains retryable", async () => {
    let current = { uid: "original" }, prepared = false;
    const subject = fixture({
        isCurrentUser: u => u === current,
        async signIn() { return {user:current, accountStatus:current.uid === "original" ? "existing" : "new"}; },
        async prepareDeletion() { return {status:prepared ? 503 : 204}; },
        async deleteFirebaseUser() { prepared = true; throw new Error("lost result"); },
    });
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), { code:"firebase-delete-failed" });
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), { status:503 });
    await subject.workflow.reset();
    current = {uid:"new"};
    assert.equal((await subject.workflow.signIn("google")).kind, "account-not-found");
    assert.equal(subject.workflow.preparationRecorded, true);
    assert.equal(subject.workflow.recoveryPending, true);
});

test("an interrupted sign-in during recovery still accepts only the original owner", async () => {
    const owner = { uid: "original" }, other = { uid: "other" };
    let current = owner, closed = false, removed = false;
    const subject = fixture({
        isCurrentUser: u => u === current,
        async signIn() {
            if (closed) throw Object.assign(new Error("closed"), { code: "auth/popup-closed-by-user" });
            return { user: current, accountStatus: "existing" };
        },
        async deleteFirebaseUser() { if (!removed) { removed = true; throw new Error("removal failed"); } },
    });
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), { code: "firebase-delete-failed" });
    closed = true;
    await assert.rejects(subject.workflow.signIn("google"), { code: "sign-in-interrupted" });
    assert.equal(subject.workflow.recoveryPending, true);
    closed = false;
    current = other;
    await assert.rejects(subject.workflow.signIn("google"), { code: "different-account" });
    current = owner;
    await subject.workflow.signIn("google");
    assert.equal((await subject.workflow.deleteAccount()).kind, "deleted");
});

test("a removed provider identity on a new user confirms a deletion whose reply was lost", async () => {
    for (const [identities, attempted, cleanupFails, expected] of [
        [["google.com:1"], true, false, "deleted"],
        [["google.com:2"], true, false, "recovery-uncertain"],
        [[], true, false, "recovery-uncertain"],
        // Without a removal attempt the original user must still exist.
        [["google.com:1"], false, false, "account-not-found"],
        [["google.com:1"], true, true, "deleted"],
    ]) {
        const owner = { uid: "original" }, empty = { uid: "empty" };
        let current = owner;
        const subject = fixture({
            isCurrentUser: u => u === current,
            async signIn() {
                return current === owner
                    ? { user: owner, accountStatus: "existing", appleLinked: true, identities: ["google.com:1", "apple.com:9"] }
                    : { user: empty, accountStatus: "new", identities };
            },
            async prepareDeletion() { return { status: attempted ? 204 : 500 }; },
            async deleteFirebaseUser() { throw new Error("reply lost"); },
            async discardNewAccount() {
                if (cleanupFails) throw new Error("cleanup failed");
                return { appleRevocationPending: false };
            },
        });
        await subject.workflow.signIn("google");
        await assert.rejects(subject.workflow.deleteAccount(), DeletionWorkflowError);
        current = empty;
        assert.deepEqual(await subject.workflow.signIn("google"), {
            kind: expected, appleRevocationPending: attempted,
            ...(cleanupFails ? { emptyAccountRemains: true } : {}),
        });
        assert.equal(subject.workflow.recoveryPending, expected !== "deleted");
        assert.equal(subject.workflow.hasVerifiedSession, false);
    }
});

test("two lost replies still confirm the deletion without touching the newer account", async () => {
    const owner = { uid: "original" }, newer = { uid: "newer" };
    let current = owner, lost = false, identities = ["google.com:1"];
    const subject = fixture({
        isCurrentUser: u => u === current,
        async signIn() {
            if (lost) throw Object.assign(new Error("lost"), { code: "auth/network-request-failed" });
            return { user: current, accountStatus: "existing", identities };
        },
        async deleteFirebaseUser(user) { assert.equal(user, owner); throw new Error("reply lost"); },
    });
    await subject.workflow.signIn("google");
    await assert.rejects(subject.workflow.deleteAccount(), { code: "firebase-delete-failed" });
    lost = true;
    await assert.rejects(subject.workflow.signIn("google"), { code: "sign-in-interrupted" });
    lost = false;
    current = newer;
    identities = ["google.com:2"];
    await assert.rejects(subject.workflow.signIn("google"), { code: "different-account" });
    identities = ["google.com:1"];
    subject.calls.length = 0;
    assert.deepEqual(await subject.workflow.signIn("google"), {
        kind: "deleted", appleRevocationPending: false, emptyAccountRemains: true,
    });
    assert.deepEqual(subject.calls, ["sign-out"]);
    assert.equal(subject.workflow.hasVerifiedSession, false);
    assert.equal(subject.workflow.recoveryPending, false);
});

test("the review step explains the confirmation to translators and screen readers", () => {
    const html = readFileSync(new URL("../account-deletion.html", import.meta.url), "utf8");
    assert.match(html, /<strong translate="no">DELETE<\/strong>/);
    assert.match(html, /id="delete-hint"/);
    assert.equal(html.match(/aria-describedby="delete-hint"/g).length, 2);
    assert.match(html, /id="status"[^>]*tabindex="-1"/);
    assert.match(html, /within 3 minutes of signing in/);
});

test("the confirmation word ignores letter case, width and surrounding spaces only", () => {
    for (const value of ["DELETE", "delete", " Delete ", "\uff24\uff25\uff2c\uff25\uff34\uff25"]) {
        assert.equal(confirmsDeletion(value), true, value);
    }
    for (const value of ["", "DELET", "DELETE.", "DE LETE", "DELETED", "L\u00d6SCHEN"]) {
        assert.equal(confirmsDeletion(value), false, value);
    }
});

test("account age flags only an account first used within the hour before sign-in", () => {
    const created = "Thu, 24 Dec 2026 01:00:00 GMT";
    const at = lastSignInTime => describeAccountAge({ creationTime: created, lastSignInTime });
    assert.equal(at("Thu, 24 Dec 2026 01:00:14 GMT").recent, true);
    assert.equal(at("Thu, 24 Dec 2026 01:59:59 GMT").recent, true);
    assert.equal(at("Thu, 24 Dec 2026 02:00:00 GMT").recent, false);
    assert.equal(at(undefined).recent, false);
    assert.equal(at(created).created.toISOString(), "2026-12-24T01:00:00.000Z");
    for (const metadata of [undefined, {}, { creationTime: "never" }]) {
        assert.deepEqual(describeAccountAge(metadata), { created: null, recent: false });
    }
});
