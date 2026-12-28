import { initializeApp } from "https://www.gstatic.com/firebasejs/12.16.0/firebase-app.js";
import {
    GoogleAuthProvider,
    OAuthProvider,
    deleteUser,
    getAdditionalUserInfo,
    initializeAuth,
    browserPopupRedirectResolver,
    getIdToken,
    getIdTokenResult,
    inMemoryPersistence,
    revokeAccessToken,
    signInWithPopup,
    signOut,
} from "https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js";

import {
    DeletionWorkflowError,
    confirmsDeletion,
    createDeletionWorkflow,
    deletionEndpointFor,
    describeAccountAge,
    diagnosticCodeFor,
    recentLogin,
    fetchWithTimeout,
    membershipUnavailable,
} from "./account-deletion-controller.mjs";

const deletionEndpoint = deletionEndpointFor(window.location);
const elements = {
    status: document.querySelector("#status"),
    signInPanel: document.querySelector("#sign-in-panel"),
    confirmationPanel: document.querySelector("#confirmation-panel"),
    completionPanel: document.querySelector("#completion-panel"),
    googleSignIn: document.querySelector("#google-sign-in"),
    appleSignIn: document.querySelector("#apple-sign-in"),
    membership: document.querySelector("#membership"),
    verifiedProvider: document.querySelector("#verified-provider"),
    acknowledge: document.querySelector("#acknowledge-consequences"),
    deletePhrase: document.querySelector("#delete-phrase"),
    deleteAccount: document.querySelector("#delete-account"),
    useDifferentAccount: document.querySelector("#use-different-account"),
    appleFollowUp: document.querySelector("#apple-follow-up"),
    recentAccount: document.querySelector("#recent-account"),
    selectedAccount: document.querySelector("#selected-account"),
    newerAccount: document.querySelector("#newer-account"),
};

const embedded = window.self !== window.top;
let auth = null;
let googleProvider = null;
let appleProvider = null;
let signInUncertain = false;
let visitGeneration = 0;
let operationActive = false;
let cooldownTimer;
let coolingDown = false;
let focusBeforeOperation = null;
const deleteLabel = elements.deleteAccount.textContent.trim();

export async function start(firebaseConfig) {
    if (embedded || deletionEndpoint == null || firebaseConfig?.projectId !== "mahjongleh-433ce"
        || firebaseConfig?.authDomain !== "mahjongleh-433ce.firebaseapp.com"
        || !firebaseConfig?.apiKey || !firebaseConfig?.appId) {
        disableInteractiveControls();
        showStatus("Secure sign-in is unavailable. Try again later. Guests can delete their account in MahjongLeh.");
        return;
    }
    showStatus("Loading secure sign-in…");
    // On phones Firebase waits for a Google script here. It can stall without failing.
    const slowLoad = setTimeout(() => showStatus(
        "Secure sign-in is taking too long to load. Check your connection and any content blocker, then reload this page.",
        "error",
    ), 12_000);
    try {
        const app = initializeApp(firebaseConfig);
        auth = initializeAuth(app, {
            persistence: inMemoryPersistence,
            popupRedirectResolver: browserPopupRedirectResolver,
        });
        await auth.authStateReady();
        googleProvider = new GoogleAuthProvider();
        googleProvider.setCustomParameters({ prompt: "select_account" });
        appleProvider = new OAuthProvider("apple.com");
        elements.status.hidden = true;
        enableSignIn();
        // Unlike onAuthStateChanged, this also reports a late sign-in to the same account.
        // That replaces the user object this review belongs to.
        auth.onIdTokenChanged(user => {
            if (lookup && lookup.user !== user) clearMembership();
            // A closed popup can still finish a credential exchange. Never
            // adopt the late user or remove an account without its metadata.
            // A running operation checks that its own user is still current.
            if (!user || !signInUncertain || operationActive || user !== auth.currentUser
                || workflow.ownsSession(user)) return;
            if (elements.confirmationPanel.hidden) {
                void safeSignOut();
            } else {
                void resetFlow().then(() => showStatus(
                    messageForError(new DeletionWorkflowError("session-changed")), "error",
                ));
            }
        });
        window.addEventListener("pagehide", () => {
            visitGeneration++;
            clearTimeout(cooldownTimer);
            clearMembership();
            clearConsent();
        });
        window.addEventListener("pageshow", event => {
            if (!event.persisted) return;
            clearConsent();
            if (operationActive || elements.confirmationPanel.hidden) return;
            if (workflow.ownsSession(auth.currentUser)) {
                updateDeleteAvailability();
                void showMembership();
            } else {
                void resetFlow();
            }
        });
    } catch {
        disableInteractiveControls();
        showStatus(
            "Secure sign-in could not be initialized. Please "
            + "retry later or contact PlayLeh support.",
            "error",
        );
    } finally {
        clearTimeout(slowLoad);
    }
}

const workflow = createDeletionWorkflow({
    isCurrentUser(user) { return auth?.currentUser === user; },

    async signIn(provider) {
        const firebaseProvider = provider === "google" ? googleProvider : appleProvider;
        const result = await signInWithPopup(auth, firebaseProvider);
        const additionalInfo = getAdditionalUserInfo(result);
        const appleCredential = provider === "apple"
            ? OAuthProvider.credentialFromResult(result)
            : null;
        return {
            user: result.user,
            appleLinked: provider === "apple" || result.user.providerData.some(item => item.providerId === "apple.com"),
            accountStatus: typeof additionalInfo?.isNewUser !== "boolean"
                ? "unknown"
                : additionalInfo.isNewUser ? "new" : "existing",
            appleAccessToken: appleCredential?.accessToken ?? null,
            identities: result.user.providerData.map(item => `${item.providerId}:${item.uid}`),
        };
    },

    async discardNewAccount(candidate) {
        let appleRevocationPending = candidate.appleLinked && !candidate.appleAccessToken;
        if (candidate.appleAccessToken != null) {
            try {
                await revokeAccessToken(auth, candidate.appleAccessToken);
            } catch {
                appleRevocationPending = true;
            }
        }
        try {
            if (auth.currentUser !== candidate.user) throw new DeletionWorkflowError("session-changed");
            await deleteUser(candidate.user);
        } catch {
            throw new DeletionWorkflowError("new-account-cleanup-failed", {
                appleRevocationPending,
            });
        } finally {
            await safeSignOut();
        }
        return { appleRevocationPending };
    },

    async getFreshIDToken(session) {
        if (auth.currentUser !== session.user) {
            throw new DeletionWorkflowError("session-changed");
        }
        const generation = visitGeneration;
        const started = Date.now();
        const refreshed = await getIdTokenResult(session.user, true);
        if (generation !== visitGeneration || !hasConsent()) {
            throw new DeletionWorkflowError("confirmation-expired");
        }
        if (!recentLogin(refreshed.claims, Date.now() - started)) {
            throw new DeletionWorkflowError("login-stale");
        }
        return refreshed.token;
    },

    async prepareDeletion(idToken) {
        // Closing the page from here can leave the account partly deleted.
        window.addEventListener("beforeunload", warnBeforeLeaving);
        return fetchWithTimeout(
            fetch,
            deletionEndpoint,
            {
                method: "DELETE",
                headers: { Authorization: `Bearer ${idToken}` },
                body: null,
                credentials: "omit",
                cache: "no-store",
                redirect: "error",
                referrerPolicy: "no-referrer",
            },
            30_000,
        );
    },

    async revokeAppleAccessToken(token) {
        await revokeAccessToken(auth, token);
    },

    async deleteFirebaseUser(user) {
        if (auth.currentUser !== user) {
            throw new DeletionWorkflowError("session-changed");
        }
        await deleteUser(user);
    },

    signOut: safeSignOut,
});

// Each lookup belongs to a single verified sign-in. It runs outside the
// destructive workflow so a slow read cannot hold its operation lock.
let lookup = null;

function clearMembership() {
    if (lookup) {
        clearTimeout(lookup.timer);
        lookup.controller.abort();
        lookup = null;
    }
    elements.membership.hidden = true;
    elements.membership.textContent = "";
}

async function showMembership() {
    clearMembership();
    const user = auth.currentUser;
    if (!workflow.ownsSession(user) || workflow.recoveryPending) return;
    elements.membership.hidden = false;
    elements.membership.textContent = membershipUnavailable;
    if (typeof AbortController !== "function") return;
    const visit = { user, controller: new AbortController() };
    lookup = visit;
    const current = () => lookup === visit && auth.currentUser === user
        && workflow.ownsSession(user) && !visit.controller.signal.aborted;
    elements.membership.textContent = "Checking Supporter status…";
    visit.timer = setTimeout(() => {
        if (current()) elements.membership.textContent = membershipUnavailable;
        visit.controller.abort();
    }, 6000);
    try {
        const { readMembership } = await import("./account-deletion-membership.mjs");
        if (!current()) return;
        const token = await getIdToken(user);
        if (!current()) return;
        if (typeof token !== "string" || !token.trim()) {
            elements.membership.textContent = membershipUnavailable;
            return;
        }
        const message = await readMembership(deletionEndpoint, token, visit.controller.signal);
        if (current()) elements.membership.textContent = message;
    } catch {
        if (current()) elements.membership.textContent = membershipUnavailable;
    } finally {
        clearTimeout(visit.timer);
    }
}

function enableSignIn() {
    elements.signInPanel.hidden = false;
    elements.googleSignIn.disabled = false;
    elements.appleSignIn.disabled = false;
    elements.googleSignIn.addEventListener("click", () => beginSignIn("google"));
    elements.appleSignIn.addEventListener("click", () => beginSignIn("apple"));
    elements.acknowledge.addEventListener("change", updateDeleteAvailability);
    elements.deletePhrase.addEventListener("input", updateDeleteAvailability);
    elements.deleteAccount.addEventListener("click", completeDeletion);
    elements.useDifferentAccount.addEventListener("click", resetFlow);
}

function showRecoverySupport(outcome, cleanupConfirmed) {
    elements.signInPanel.hidden = !cleanupConfirmed;
    showStatus(
        (cleanupConfirmed
            ? "We removed the empty account created by this sign-in. If you chose a different account, sign in again with the original one. If you chose the original one, contact support."
            : "We also could not confirm removal of the empty account created by this sign-in. Contact support for help with the sign-in problem."),
        "error", outcome,
    );
}

function warnBeforeLeaving(event) {
    event.preventDefault();
}

function describeAccount(provider) {
    const { created, recent } = describeAccountAge(auth.currentUser?.metadata);
    elements.verifiedProvider.textContent = `Verified with ${provider === "apple" ? "Apple" : "Google"}.`
        + (created ? ` This MahjongLeh account was created on ${created.toLocaleDateString(undefined, { dateStyle: "long" })}.` : "");
    elements.recentAccount.hidden = !recent;
    elements.selectedAccount.hidden = recent;
    describeSwitchButton();
}

function describeSwitchButton() {
    const recovering = workflow.recoveryPending;
    elements.useDifferentAccount.textContent = recovering ? "Sign in again" : "Use a different account";
    // Only the account that started the request can continue it, so its age no longer matters.
    if (recovering) elements.recentAccount.hidden = true;
}

function showCompletion(result) {
    elements.confirmationPanel.hidden = true;
    elements.signInPanel.hidden = true;
    elements.completionPanel.hidden = false;
    elements.appleFollowUp.hidden = !result.appleRevocationPending;
    elements.newerAccount.hidden = !result.emptyAccountRemains;
    showStatus("Account deletion completed.", "success");
    document.querySelector("#completion-title")?.focus();
}

async function beginSignIn(provider) {
    setBusy(true);
    showStatus("Opening secure sign-in…");
    // The window can open behind this one, or never open if a script stalls.
    const slowSignIn = setTimeout(() => showStatus(
        "Use the window that opened to finish signing in. If you can’t find it, "
            + (workflow.recoveryPending ? "wait a moment, or reload this page as a last resort." : "reload this page and try again."),
    ), 15_000);
    try {
        const result = await workflow.signIn(provider);
        if (result.kind === "deleted") {
            showCompletion(result);
            return;
        }
        // An unlinked sign-in proves nothing about an original account whose deletion is unfinished.
        if (result.kind === "recovery-uncertain" || (result.kind === "account-not-found" && workflow.recoveryPending)) {
            showRecoverySupport(result, true);
            return;
        }
        if (result.kind === "account-not-found") {
            showStatus(
                "No MahjongLeh account is linked to that sign-in. If you already deleted the account that was linked to it, that account is gone. "
                + "Otherwise, try the Apple or Google account you use in MahjongLeh. We removed the empty account this sign-in created.",
                "error", result,
            );
            return;
        }
        describeAccount(provider);
        elements.signInPanel.hidden = true;
        elements.confirmationPanel.hidden = false;
        void showMembership();
        elements.deletePhrase.value = "";
        elements.acknowledge.checked = false;
        updateDeleteAvailability();
        showStatus("Sign-in verified. Review the selected account and deletion consequences before continuing.", "success");
        document.querySelector("#confirmation-title")?.focus();
    } catch (error) {
        if (error instanceof DeletionWorkflowError
            && (error.code === "account-status-unknown" || error.code === "sign-in-interrupted")) {
            signInUncertain = true;
        }
        // A late user from an earlier attempt can arrive while this one runs.
        if (auth.currentUser && !workflow.ownsSession(auth.currentUser)) await safeSignOut();
        if (error instanceof DeletionWorkflowError && error.code === "recovery-cleanup-failed") {
            showRecoverySupport(error, false);
            return;
        }
        if (error instanceof DeletionWorkflowError
            && (error.code === "new-account-cleanup-failed" || error.code === "account-status-unknown")) {
            elements.signInPanel.hidden = true;
        }
        showStatus(messageForError(error), "error", error);
    } finally {
        clearTimeout(slowSignIn);
        setBusy(false);
    }
}

async function completeDeletion() {
    if (operationActive || workflow.retrySecondsRemaining || !hasConsent()) {
        return;
    }
    setBusy(true);
    clearMembership();
    showStatus("Submitting the deletion request. Do not close this page…");
    try {
        const result = await workflow.deleteAccount();
        showCompletion(result);
    } catch (error) {
        if (error instanceof DeletionWorkflowError && error.preparationCompleted) {
            await resetToSignIn();
            showStatus("Sign in again with the same account and retry.", "error");
        } else {
            const signInAgain = !workflow.hasVerifiedSession || error?.status === 401 || error?.code === "sign-in-required";
            // A timed retry repeats the request the player just confirmed for this account.
            const keepConsent = !signInAgain && workflow.retrySecondsRemaining > 0 && hasConsent();
            if (!keepConsent) clearConsent();
            describeSwitchButton();
            const confirmAgain = !signInAgain && !keepConsent && error?.status !== 403 && error?.code !== "confirmation-expired";
            showStatus(messageForError(error)
                + (confirmAgain ? " To retry, tick the box and type DELETE again." : ""), "error", error);
            if (signInAgain) {
                await resetToSignIn();
            } else if (!workflow.recoveryPending) {
                void showMembership();
            }
        }
    } finally {
        window.removeEventListener("beforeunload", warnBeforeLeaving);
        setBusy(false);
    }
}

async function resetFlow() {
    setBusy(true);
    try {
        await resetToSignIn();
        showStatus(workflow.recoveryPending
            ? "Sign in with the same account to finish your deletion request."
            : "Sign-in cleared. You can now choose a different account.");
    } finally {
        setBusy(false);
    }
}

async function resetToSignIn() {
    clearMembership();
    await workflow.reset();
    elements.confirmationPanel.hidden = true;
    elements.completionPanel.hidden = true;
    elements.signInPanel.hidden = false;
    elements.deletePhrase.value = "";
    elements.acknowledge.checked = false;
    updateDeleteAvailability();
    // Keep the error banner in view while restoring the keyboard entry point.
    document.querySelector("#sign-in-title")?.focus({ preventScroll: true });
}

function hasConsent() {
    return elements.acknowledge.checked && confirmsDeletion(elements.deletePhrase.value);
}

function clearConsent() {
    elements.deletePhrase.value = "";
    elements.acknowledge.checked = false;
    elements.deleteAccount.disabled = true;
}

function updateDeleteAvailability() {
    clearTimeout(cooldownTimer);
    const seconds = workflow.retrySecondsRemaining;
    elements.deleteAccount.disabled = operationActive || !workflow.hasVerifiedSession || !hasConsent() || seconds > 0;
    const label = seconds ? `Retry in ${seconds}s` : deleteLabel;
    if (elements.deleteAccount.textContent.trim() !== label) elements.deleteAccount.textContent = label;
    if (seconds) {
        cooldownTimer = setTimeout(updateDeleteAvailability, 1000);
    } else if (coolingDown && !elements.deleteAccount.disabled) {
        // Do not scroll. The player may be reading elsewhere when the wait ends.
        showStatus("You can press the delete button again now.", "info", null, false);
    }
    coolingDown = seconds > 0;
}

function setBusy(busy) {
    // Disabling the button that was just used drops keyboard focus.
    if (busy) focusBeforeOperation = document.activeElement;
    operationActive = busy;
    elements.googleSignIn.disabled = busy;
    elements.appleSignIn.disabled = busy;
    elements.useDifferentAccount.disabled = busy;
    elements.acknowledge.disabled = busy;
    elements.deletePhrase.disabled = busy;
    if (busy) {
        elements.deleteAccount.disabled = true;
    } else {
        updateDeleteAvailability();
        restoreFocus();
    }
}

function restoreFocus() {
    const active = document.activeElement;
    // A button in a card that was just hidden still counts as active for a moment.
    if (active && active !== document.body && !active.disabled && active.getClientRects().length > 0) return;
    const target = [
        focusBeforeOperation,
        document.querySelector("#confirmation-title"),
        document.querySelector("#sign-in-title"),
        elements.status,
    ].find(item => item && item !== document.body && !item.disabled && item.getClientRects().length > 0);
    target?.focus({ preventScroll: true });
}

function disableInteractiveControls() {
    elements.googleSignIn.disabled = true;
    elements.appleSignIn.disabled = true;
    elements.acknowledge.disabled = true;
    elements.deletePhrase.disabled = true;
    elements.deleteAccount.disabled = true;
    elements.useDifferentAccount.disabled = true;
}

function showStatus(message, kind = "info", outcome = null, scroll = true) {
    if (workflow.preparationRecorded) {
        message = "Your request was recorded. Deletion of your original account is still unconfirmed. " + message;
    } else if (workflow.recoveryPending) {
        message = "We can’t confirm yet that your account was deleted. " + message;
    }
    if (workflow.appleRevocationPending || outcome?.appleRevocationPending === true) {
        message += " If MahjongLeh is still connected, you can remove it in your Apple Account settings.";
    }
    elements.status.className = kind === "error"
        ? "status status-error"
        : kind === "success" ? "status status-success" : "status";
    // Errors in a destructive flow should be announced assertively.
    elements.status.setAttribute("role", kind === "error" ? "alert" : "status");
    elements.status.setAttribute("aria-live", kind === "error" ? "assertive" : "polite");
    elements.status.hidden = false;
    elements.status.textContent = message;
    // The banner sits above all three cards, so it can be far outside the viewport of someone who
    // just tapped a control near the bottom of a card on a phone. `nearest` does nothing when the
    // banner is already on screen.
    if (scroll) elements.status.scrollIntoView?.({ block: "nearest" });
}

// Give support something to act on. These codes never contain account details.
function supportReference(error) {
    const code = error?.causeCode ?? diagnosticCodeFor(error);
    return ` Error code: ${code}${error?.status ? `-${error.status}` : ""}.`;
}

function messageForError(error) {
    if (error instanceof DeletionWorkflowError && error.code !== "sign-in-interrupted") {
        if (error.code === "login-stale") {
            return "Your sign-in is too old. Sign in again, then confirm within 3 minutes.";
        }
        if (error.code === "confirmation-expired") {
            return "Please review and confirm deletion again.";
        }
        if (error.code === "different-account") {
            return "This is a different account. Sign in with the account that started the request. To delete another account, start a separate request in a new tab.";
        }
        if (error.code === "operation-in-progress") {
            return "Another account operation is already in progress.";
        }
        if (error.code === "account-status-unknown") {
            return "We could not verify whether this account was already linked to MahjongLeh. Reload this page to try again, or contact support."
                + supportReference(error);
        }
        if (error.code === "new-account-cleanup-failed") {
            return "That sign-in was not linked to a MahjongLeh account. It created an empty account that we could not remove. To delete your real account, reload this page and choose the sign-in you use in MahjongLeh. If that does not work, contact support."
                + supportReference(error);
        }
        if (error.code === "session-changed" || error.code === "sign-in-required") {
            return "Your sign-in on this page changed. Sign in again before retrying.";
        }
        if (error.code === "preparation-unknown" || error.code === "request-timeout") {
            return "We got no reply from the deletion service. Some steps may already be complete. If this keeps happening, contact support."
                + supportReference(error);
        }
        if (error.code === "backend-rejected") {
            if (error.status === 401) {
                return "We could not verify your sign-in. Sign in again before retrying.";
            }
            if (error.status === 403) {
                return "We could not verify this request. Contact support for help with this error." + supportReference(error);
            }
            if (error.status === 429 || error.status === 503) {
                const reason = error.status === 429 ? "Too many attempts." : "Some deletion steps may already be complete.";
                return reason + (workflow.retrySecondsRemaining ? " You can press the delete button again when the countdown ends."
                    : workflow.hasVerifiedSession ? "" : " Sign in again to continue.");
            }
            return "Some steps may already be complete. If this keeps happening, contact support." + supportReference(error);
        }
    }
    const code = error?.causeCode ?? (typeof error?.code === "string" ? error.code : "");
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
        return "Sign-in did not finish. If you closed the window, try again. If you completed the sign-in, check your connection and try again.";
    }
    if (code === "auth/network-request-failed" && error?.code !== "sign-in-interrupted") {
        // Refreshing the sign-in failed before anything was sent to our server.
        return "We could not reach the sign-in service. Check your connection.";
    }
    if (code === "auth/internal-error" || code === "auth/network-request-failed") {
        // Firebase remembers some failed checks until the page is reloaded. Reloading
        // during recovery would forget which account the player was deleting.
        if (workflow.recoveryPending) {
            return "We could not reach the sign-in service. Check your connection, then try again here. Reload this page only if that keeps failing.";
        }
        return "We could not reach the sign-in service. Check your connection and any content blocker, then reload this page and try again.";
    }
    if (code === "auth/user-disabled") {
        return "This account is disabled. Contact support for help." + supportReference(error);
    }
    if (code === "auth/user-cancelled") {
        return "Sign-in was cancelled.";
    }
    if (code === "auth/popup-blocked") {
        return "The browser blocked the sign-in window. Allow pop-ups for playleh.com and retry, or open this page in Safari or Chrome.";
    }
    if (code === "auth/account-exists-with-different-credential") {
        return "That account is linked through a different provider. Try the Apple or Google method originally used in MahjongLeh.";
    }
    if (code === "auth/web-storage-unsupported"
        || code === "auth/operation-not-supported-in-this-environment") {
        return "This browser blocks the storage that secure sign-in requires. Please open this page in a standard browser such as Chrome, Safari, or Firefox.";
    }
    if (code === "auth/unauthorized-domain") {
        return "This website address is not authorized for MahjongLeh sign-in. Please open https://playleh.com/account-deletion.html directly.";
    }
    if (code === "auth/operation-not-allowed") {
        return "This sign-in provider is not configured for web account recovery yet. Please contact PlayLeh support.";
    }
    return "The account operation could not be completed. Please retry with the same account or contact support."
        + supportReference(error);
}

async function safeSignOut() {
    if (auth == null) {
        return;
    }
    try {
        await signOut(auth);
    } catch {
        // Persistence is in-memory and the workflow also discards its session.
    }
}
