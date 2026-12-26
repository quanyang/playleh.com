import { membershipUnavailable } from "./account-deletion-controller.mjs";

// The deletion page displays a historical snapshot. It never authorizes
// access, verifies payment or decides whether the owner may delete.
const stores = new Map([["APP_STORE", "App Store"], ["PLAY_STORE", "Google Play"]]);
const states = new Map([
    ["PAID", "paid"], ["GRACE", "in a grace period"], ["HOLD", "on hold"],
    ["PAUSED", "paused"], ["EXPIRED", "expired"], ["REVOKED", "revoked"],
    ["ABSENT", "no subscription recorded"],
]);
const renewals = new Map([
    ["EXPECTED", "set to renew"], ["STOPPED", "not set to renew"], ["UNKNOWN", "renewal unknown"],
]);

const noMembership = "Our records don’t show a Supporter subscription on this account, but they may be incomplete. If you may have subscribed, check your store for ongoing billing.";

function validTime(value) {
    return Number.isSafeInteger(value) && value > 0 && value <= 253402300799999;
}

function hasOnly(object, fields) {
    return object !== null && typeof object === "object" && !Array.isArray(object)
        && Object.keys(object).every(key => fields.includes(key));
}

export function describeMembership(data) {
    if (!hasOnly(data, ["version", "asOfMs", "confirmed", "stores", "pending"])
        || data.version !== 1 || !validTime(data.asOfMs) || typeof data.confirmed !== "boolean"
        || !Array.isArray(data.stores) || ![0, 2].includes(data.stores.length)) return membershipUnavailable;
    const seen = new Set();
    const lines = [];
    let hasCoverage = false;
    for (const row of data.stores) {
        if (!hasOnly(row, ["store", "state", "renewal", "observedAtMs"])
            || !stores.has(row.store) || seen.has(row.store) || !states.has(row.state)
            || !renewals.has(row.renewal) || !validTime(row.observedAtMs) || row.observedAtMs > data.asOfMs
            || (row.state === "ABSENT" && row.renewal !== "UNKNOWN")) return membershipUnavailable;
        seen.add(row.store);
        if (row.state === "ABSENT") continue;
        hasCoverage ||= row.state === "PAID" || row.state === "GRACE";
        lines.push(`${stores.get(row.store)} last reported ${states.get(row.state)}, ${renewals.get(row.renewal)} (${new Date(row.observedAtMs).toLocaleString()}).`);
    }
    if (data.confirmed && !hasCoverage) return membershipUnavailable;
    if (data.pending !== undefined) {
        const op = data.pending;
        if (!hasOnly(op, ["store", "kind"]) || !stores.has(op.store)
            || !["PURCHASE", "RESTORE"].includes(op.kind)
            || (op.kind === "PURCHASE" && !seen.size)) return membershipUnavailable;
        const store = stores.get(op.store);
        // A purchase that the stores' rows do not show may be paid and running, also with another store account.
        lines.push(op.kind === "PURCHASE"
            ? `MahjongLeh has ${op.store === "APP_STORE" ? "an" : "a"} ${store} purchase on record that this account does not show. You may have paid for it, and it may renew. Check your subscriptions in that store with every account you have used to pay.`
            : `MahjongLeh recorded an unfinished restore attempt for ${store}. Check that store for the outcome.`);
    }
    // No rows means unobserved. It does not prove that there is no subscription.
    if (!lines.length) return noMembership;
    const when = new Date(data.asOfMs).toLocaleString();
    lines.unshift(data.confirmed
        ? `Our records showed that you had Supporter, our paid subscription, at ${when}. You will lose it when you delete this account.`
        : `We couldn’t confirm whether you had Supporter, our paid subscription, at ${when}. Check both stores for any ongoing billing.`);
    return lines.join("\n");
}

export async function readMembership(endpoint, token, signal) {
    const response = await fetch(endpoint + "/membership", {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal,
    });
    if (response.status !== 200 || response.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json"
        || response.headers.get("Cache-Control") !== "no-store" || !response.body) return membershipUnavailable;
    const reader = response.body.getReader();
    const bytes = new Uint8Array(4096);
    let length = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (length + value.length > bytes.length) {
            void reader.cancel().catch(() => {});
            return membershipUnavailable;
        }
        bytes.set(value, length);
        length += value.length;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    const data = JSON.parse(text);
    // The server emits compact JSON with ASCII enum values. Reject duplicate
    // keys rather than allowing a second value to override a billing warning.
    return JSON.stringify(data) === text ? describeMembership(data) : membershipUnavailable;
}
