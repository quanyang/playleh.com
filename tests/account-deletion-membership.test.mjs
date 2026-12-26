import assert from "node:assert/strict";
import test from "node:test";

import { describeMembership, readMembership } from "../js/account-deletion-membership.mjs";
import { createDeletionWorkflow, membershipUnavailable } from "../js/account-deletion-controller.mjs";

const apple = { store: "APP_STORE", state: "PAID", renewal: "EXPECTED", observedAtMs: 1700000000000 };
const play = { store: "PLAY_STORE", state: "GRACE", renewal: "UNKNOWN", observedAtMs: 1700000000000 };
const both = { version: 1, asOfMs: 1700000001000, confirmed: true, stores: [apple, play] };

test("both billing stores, renewal and grace are distinguished from access", () => {
    const text = describeMembership(both);
    assert.match(text, /records showed that you had Supporter, our paid subscription.*You will lose it/);
    assert.match(text, /App Store last reported paid, set to renew/);
    assert.match(text, /Google Play last reported in a grace period, renewal unknown/);
    const stale = describeMembership({ ...both, confirmed: false });
    assert.match(stale, /couldn’t confirm/);
    assert.match(stale, /App Store last reported paid/);
    for (const state of ["HOLD", "PAUSED", "REVOKED", "EXPIRED"]) {
        assert.match(describeMembership({ ...both, confirmed: false, stores: [{ ...apple, state, renewal: "STOPPED" }, play] }), /not set to renew/);
    }
});

test("unobserved and pending results never imply cancellation", () => {
    const unobserved = { ...both, confirmed: false, stores: [] };
    // Say what our records show without claiming that there is no subscription.
    const none = describeMembership(unobserved);
    assert.match(none, /^Our records don’t show a Supporter subscription on this account, but they may be incomplete\..*check your store for ongoing billing\.$/);
    assert.equal(describeMembership({ ...unobserved, confirmed: true }), membershipUnavailable);
    const pending = { store: "PLAY_STORE", kind: "RESTORE" };
    assert.match(describeMembership({ ...unobserved, pending }), /MahjongLeh recorded an unfinished restore attempt for Google Play/);
    const stores = [apple, play].map(row => ({ ...row, state: "ABSENT", renewal: "UNKNOWN" }));
    assert.equal(describeMembership({ ...unobserved, stores }), none);
    // The purchase may be paid and running, perhaps with another store account.
    for (const [store, name] of [["APP_STORE", "an App Store"], ["PLAY_STORE", "a Google Play"]]) {
        assert.ok(describeMembership({ ...unobserved, stores, pending: { store, kind: "PURCHASE" } }).endsWith(
            `\nMahjongLeh has ${name} purchase on record that this account does not show. You may have paid for it, and it may renew. Check your subscriptions in that store with every account you have used to pay.`));
    }
});

test("invalid, incomplete or contradictory observations use the generic warning", () => {
    for (const invalid of [
        null, {}, { ...both, version: 2 }, { ...both, asOfMs: 1 }, { ...both, confirmed: 1 },
        { ...both, stores: [apple, apple] }, { ...both, stores: [play] }, { ...both, stores: [] },
        { ...both, stores: [apple, { ...play, state: "NEW" }] }, { ...both, pending: null },
        { ...both, pending: { store: "OTHER", kind: "PURCHASE" } }, { ...both, id: "private" },
    ]) assert.equal(describeMembership(invalid), membershipUnavailable);
});

test("only a bounded, private, versioned success is displayed", async t => {
    const endpoint = "https://mahjong-go.playleh.com/v1/account";
    const signal = new AbortController().signal;
    let response;
    t.mock.method(globalThis, "fetch", async (url, options) => {
        assert.equal(url, endpoint + "/membership");
        assert.deepEqual(options, {
            method: "GET", headers: { Authorization: "Bearer synthetic" }, signal,
            credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
        });
        return response;
    });
    const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
    const body = JSON.stringify(both);
    for (const invalid of [
        new Response(body), new Response(body, { status: 503, headers }),
        new Response(body, { headers: { "Content-Type": "application/json" } }),
        new Response(body.replace('{"version":1', '{"version":2,"version":1'), { headers }),
        new Response(" ".repeat(4097), { headers }),
    ]) {
        response = invalid;
        assert.equal(await readMembership(endpoint, "synthetic", signal), membershipUnavailable);
    }
    response = new Response(body, { headers });
    assert.equal(await readMembership(endpoint, "synthetic", signal), describeMembership(both));
});

test("only the verified user object can retrieve membership, even with the same UID", async () => {
    let user = { uid: "one" };
    const original = user;
    const workflow = createDeletionWorkflow({
        async signIn() { return { user, accountStatus: "existing" }; },
        async signOut() {},
        isCurrentUser: candidate => candidate === user,
    });
    assert.equal(workflow.ownsSession(original), false);
    await workflow.signIn("google");
    assert.equal(workflow.ownsSession(original), true);
    user = { uid: "one" };
    assert.equal(workflow.ownsSession(original), false);
    assert.equal(workflow.ownsSession(user), false);
    await workflow.reset();
    await workflow.signIn("apple");
    assert.equal(workflow.ownsSession(user), true);
    assert.equal(workflow.ownsSession(original), false);
});
