export const membershipUnavailable = "We couldn’t confirm your Supporter status. Check both stores for subscriptions. You can still delete your account.";

export class DeletionWorkflowError extends Error {
    constructor(code, options = {}) {
        super(code);
        this.name = "DeletionWorkflowError";
        this.code = code;
        this.status = options.status ?? null;
        this.retryAfterSeconds = options.retryAfterSeconds ?? 0;
        this.preparationCompleted = options.preparationCompleted ?? false;
        this.appleRevocationPending = options.appleRevocationPending ?? false;
    }
}

export function deletionEndpointFor(pageLocation) {
    if (pageLocation?.origin === "https://playleh.com") {
        return "https://mahjong-go.playleh.com/v1/account";
    }
    // Live Firebase must never be paired with local deletion preparation.
    return null;
}

// A forced refresh advances iat but preserves auth_time. Leave headroom for
// preparation and revocation. Elapsed time also covers a suspended refresh.
export function recentLogin(claims, elapsedMs) {
    const { iat, auth_time: authenticated } = claims ?? {};
    return Number.isSafeInteger(iat) && Number.isSafeInteger(authenticated)
        && authenticated > 0 && iat >= authenticated && elapsedMs >= 0
        && (iat - authenticated) * 1000 + elapsedMs < 180_000;
}

export async function fetchWithTimeout(
    fetchImplementation,
    input,
    init = {},
    timeoutMilliseconds = 30_000,
    runtime = {},
) {
    const AbortControllerImplementation = runtime.AbortController
        ?? globalThis.AbortController;
    const setTimer = runtime.setTimeout ?? globalThis.setTimeout;
    const clearTimer = runtime.clearTimeout ?? globalThis.clearTimeout;

    if (typeof AbortControllerImplementation !== "function"
        || typeof setTimer !== "function"
        || typeof clearTimer !== "function") {
        throw new DeletionWorkflowError("request-timeout");
    }

    const controller = new AbortControllerImplementation();
    let timedOut = false;
    const timeoutID = setTimer(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMilliseconds);

    try {
        return await fetchImplementation(input, {
            ...init,
            signal: controller.signal,
        });
    } catch (error) {
        if (timedOut) {
            throw new DeletionWorkflowError("request-timeout");
        }
        throw error;
    } finally {
        clearTimer(timeoutID);
    }
}

export function diagnosticCodeFor(error) {
    if (error instanceof DeletionWorkflowError
        && /^[a-z0-9-]+$/.test(error.code)) {
        return `workflow/${error.code}`;
    }

    const externalCode = typeof error?.code === "string" ? error.code : "";
    if (/^auth\/[a-z0-9-]+$/.test(externalCode)) {
        return externalCode;
    }

    const errorName = typeof error?.name === "string" ? error.name : "";
    if (/^[A-Za-z][A-Za-z0-9]*Error$/.test(errorName)) {
        return errorName;
    }

    return "unknown";
}

// These popup outcomes do not indicate that a provider account was created.
// A lost result is different: the next popup may now report an existing account.
const nonCreatingSignInErrors = new Set([
    "auth/popup-blocked",
    // Popup closure can race an accepted credential exchange. Treat it as unknown.
    "auth/user-cancelled",
    "auth/account-exists-with-different-credential",
    "auth/web-storage-unsupported",
    "auth/operation-not-supported-in-this-environment",
    "auth/unauthorized-domain",
    "auth/operation-not-allowed",
]);

function retryDelaySeconds(response, wallNow = Date.now) {
    const value = response.headers?.get("Retry-After")?.trim() ?? "";
    if (/^[0-9]+$/.test(value)) {
        const seconds = Number(value);
        if (Number.isSafeInteger(seconds * 1000)) return seconds;
    }
    // Convert HTTP dates once, then keep counting down on the monotonic clock.
    // Avoid Date.parse's permissive interpretation of bare numbers and local dates.
    if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
        const deadline = Date.parse(value);
        if (Number.isFinite(deadline)) return Math.max(0, Math.ceil((deadline - wallNow()) / 1000));
    }
    return 3;
}

export function createDeletionWorkflow(dependencies) {
    let session = null;
    // Scope recovery to this open page. Never persist a UID, provider result or bearer.
    let pendingUID = null;
    let reauthUID = null;
    let preparationRecorded = false;
    let removalAttempted = false;
    let pendingAppleRevocation = false;
    // A provider can present an unremoved empty account as existing on a later sign-in.
    // Keep this page on the support route even after a reset.
    let signInFailure = null;
    const cooldowns = new Map();
    let busy = false;
    const now = dependencies.now ?? (() => performance.now());

    function requireCurrent(user, preparationCompleted = false, appleRevocationPending = false) {
        if (!user || !dependencies.isCurrentUser(user)) {
            throw new DeletionWorkflowError("session-changed", { preparationCompleted, appleRevocationPending });
        }
    }

    async function exclusively(operation) {
        if (busy) {
            throw new DeletionWorkflowError("operation-in-progress");
        }
        busy = true;
        try {
            return await operation();
        } catch (error) {
            if ((error instanceof DeletionWorkflowError && error.code === "session-changed")
                || (session && !dependencies.isCurrentUser(session.user))) {
                session = null;
                await bestEffortSignOut(dependencies);
            }
            throw error;
        } finally {
            busy = false;
        }
    }

    return {
        get hasVerifiedSession() {
            return session !== null;
        },

        ownsSession(user) {
            return !!user && session?.user === user && session.uid === user.uid
                && dependencies.isCurrentUser(user);
        },

        get retrySecondsRemaining() {
            const cooldown = session && cooldowns.get(session.uid);
            return cooldown ? Math.max(0, Math.ceil((cooldown.retryAt - now()) / 1000)) : 0;
        },

        get recoveryPending() {
            return pendingUID !== null;
        },

        get preparationRecorded() {
            return preparationRecorded;
        },

        get appleRevocationPending() {
            return pendingAppleRevocation;
        },

        async signIn(provider) {
            return exclusively(async () => {
                if (signInFailure) throw signInFailure;
                if (provider !== "google" && provider !== "apple") {
                    throw new DeletionWorkflowError("unsupported-provider");
                }
                if (session !== null) {
                    session = null;
                    await bestEffortSignOut(dependencies);
                }
                let candidate;
                try {
                    candidate = await dependencies.signIn(provider);
                } catch (error) {
                    if (nonCreatingSignInErrors.has(error?.code)) throw error;
                    // Use the same support-only path as missing account metadata.
                    candidate = null;
                }
                if (candidate?.accountStatus === "new") {
                    let cleanup;
                    try {
                        // Never remove a stale user. A lost session also leaves cleanup unresolved.
                        requireCurrent(candidate.user, false, provider === "apple" || candidate.appleLinked === true);
                        cleanup = await dependencies.discardNewAccount(candidate);
                    } catch (error) {
                        session = null;
                        await bestEffortSignOut(dependencies);
                        const code = pendingUID !== null ? "recovery-cleanup-failed" : "new-account-cleanup-failed";
                        signInFailure = new DeletionWorkflowError(code, {
                            appleRevocationPending: pendingAppleRevocation
                                || (error instanceof DeletionWorkflowError && error.appleRevocationPending),
                        });
                        throw signInFailure;
                    }
                    // A previous delete may have succeeded despite a lost reply. Cleaning
                    // up this empty user tells us nothing about the original account.
                    return {
                        kind: removalAttempted ? "recovery-uncertain" : "account-not-found",
                        appleRevocationPending: pendingAppleRevocation || cleanup.appleRevocationPending === true,
                    };
                }
                const uid = candidate?.user?.uid;
                if (candidate?.accountStatus !== "existing" || typeof uid !== "string" || uid.length === 0) {
                    await bestEffortSignOut(dependencies);
                    signInFailure = new DeletionWorkflowError("account-status-unknown", {
                        appleRevocationPending: pendingAppleRevocation || provider === "apple" || candidate?.appleLinked === true,
                    });
                    throw signInFailure;
                }
                requireCurrent(candidate.user);
                const requiredUID = pendingUID ?? reauthUID;
                if (requiredUID !== null && uid !== requiredUID) {
                    await bestEffortSignOut(dependencies);
                    throw new DeletionWorkflowError("different-account", {
                        appleRevocationPending: pendingAppleRevocation,
                    });
                }
                // This successful sign-in proves the original Firebase user
                // still exists. Preserve its preparation and retry deadline.
                removalAttempted = false;
                reauthUID = null;
                session = {
                    uid,
                    provider,
                    user: candidate.user,
                    appleAccessToken: candidate.appleAccessToken ?? null,
                    appleLinked: provider === "apple" || candidate.appleLinked === true,
                };
                return { kind: "ready", provider };
            });
        },

        async deleteAccount() {
            return exclusively(async () => {
                if (session === null) {
                    throw new DeletionWorkflowError("sign-in-required");
                }
                const activeSession = session;
                requireCurrent(activeSession.user);
                const cooldown = cooldowns.get(activeSession.uid);
                const wait = (cooldown?.retryAt ?? 0) - now();
                if (wait > 0) {
                    throw new DeletionWorkflowError("backend-rejected", {
                        status: cooldown.status, retryAfterSeconds: Math.ceil(wait / 1000),
                    });
                }
                cooldowns.delete(activeSession.uid);
                let idToken;
                try {
                    idToken = await dependencies.getFreshIDToken(activeSession);
                } catch (error) {
                    requireCurrent(activeSession.user);
                    if (error instanceof DeletionWorkflowError && error.code === "login-stale") {
                        reauthUID = activeSession.uid;
                        session = null;
                        await bestEffortSignOut(dependencies);
                    }
                    throw error;
                }
                requireCurrent(activeSession.user);
                if (typeof idToken !== "string" || !idToken.trim()) {
                    throw new DeletionWorkflowError("sign-in-required");
                }
                let response;
                try {
                    response = await dependencies.prepareDeletion(idToken);
                } catch {
                    // The server may already have recorded one or more deletion steps.
                    pendingUID = activeSession.uid;
                    throw new DeletionWorkflowError("preparation-unknown");
                }
                if (response.status !== 204) {
                    // Only explicit authentication, permission and rate rejections
                    // exclude durable work. A proxy may replace a successful reply.
                    if (![401, 403, 429].includes(response.status)) pendingUID = activeSession.uid;
                    let seconds = 0;
                    if (response.status === 429 || response.status === 503) {
                        seconds = retryDelaySeconds(response, dependencies.wallNow);
                        cooldowns.set(activeSession.uid, { retryAt: now() + seconds * 1000, status: response.status });
                    }
                    throw new DeletionWorkflowError("backend-rejected", {
                        status: response.status, retryAfterSeconds: seconds,
                    });
                }

                pendingUID = activeSession.uid;
                preparationRecorded = true;
                // Keep the original account's follow-up across sign-outs and retries.
                // Only an Apple sign-in for this owner supplies a revocation token.
                pendingAppleRevocation ||= activeSession.appleLinked;
                requireCurrent(activeSession.user, true, pendingAppleRevocation);
                if (activeSession.provider === "apple" && activeSession.appleAccessToken != null) {
                    try {
                        await dependencies.revokeAppleAccessToken(activeSession.appleAccessToken);
                        pendingAppleRevocation = false;
                    } catch {
                        // The manual Apple step remains necessary.
                    }
                }

                const appleRevocationPending = pendingAppleRevocation;
                requireCurrent(activeSession.user, true, appleRevocationPending);
                try {
                    removalAttempted = true;
                    await dependencies.deleteFirebaseUser(activeSession.user);
                } catch {
                    session = null;
                    await bestEffortSignOut(dependencies);
                    throw new DeletionWorkflowError("firebase-delete-failed", {
                        preparationCompleted: true,
                        appleRevocationPending,
                    });
                }
                session = null;
                pendingUID = null;
                preparationRecorded = false;
                removalAttempted = false;
                pendingAppleRevocation = false;
                await bestEffortSignOut(dependencies);
                return { kind: "deleted", appleRevocationPending };
            });
        },

        async reset() {
            return exclusively(async () => {
                session = null;
                await bestEffortSignOut(dependencies);
            });
        },
    };
}

async function bestEffortSignOut(dependencies) {
    try {
        await dependencies.signOut();
    } catch {
        // The in-memory session is already discarded. A sign-out failure cannot
        // convert a failed deletion into a successful one or retain credentials here.
    }
}
