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
    createDeletionWorkflow,
    deletionEndpointFor,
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
};

const embedded = window.self !== window.top;
let auth = null;
let googleProvider = null;
let appleProvider = null;
let signInUncertain = false;
let visitGeneration = 0;
let operationActive = false;
let cooldownTimer;
const deleteLabel = elements.deleteAccount.textContent.trim();

export async function start(firebaseConfig) {
    if (embedded || deletionEndpoint == null || firebaseConfig?.projectId !== "mahjongleh-433ce"
        || firebaseConfig?.authDomain !== "mahjongleh-433ce.firebaseapp.com"
        || !firebaseConfig?.apiKey || !firebaseConfig?.appId) {
        disableInteractiveControls();
        showStatus("Secure sign-in is unavailable. Try again later. Guests can delete their account in MahjongLeh.");
        return;
    }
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
        auth.onAuthStateChanged(user => {
            if (lookup && lookup.user !== user) clearMembership();
            // A closed popup can still finish a credential exchange. Never
            // adopt the late user or remove an account without its metadata.
            if (user && signInUncertain && user === auth.currentUser) void safeSignOut();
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
            ? "We removed the empty account created by this sign-in. If you chose a different account, sign in again with the original one. "
            : "We also could not confirm removal of the empty account created by this sign-in. ")
        + "Contact support for help with the sign-in problem.",
        "error", outcome,
    );
}

async function beginSignIn(provider) {
    setBusy(true);
    showStatus("Opening secure sign-in…");
    try {
        const result = await workflow.signIn(provider);
        if (result.kind === "recovery-uncertain") {
            showRecoverySupport(result, true);
            return;
        }
        if (result.kind === "account-not-found") {
            showStatus(
                "No existing MahjongLeh account was linked to that provider account. "
                + "The new empty sign-in account was removed. Try the provider and account used in MahjongLeh.",
                "error", result,
            );
            return;
        }
        elements.useDifferentAccount.textContent = workflow.recoveryPending ? "Sign in again" : "Use a different account";
        elements.verifiedProvider.textContent = provider === "apple"
            ? "Verified with Apple. No account identifier is shown on this page."
            : "Verified with Google. No account identifier is shown on this page.";
        elements.signInPanel.hidden = true;
        elements.confirmationPanel.hidden = false;
        void showMembership();
        elements.deletePhrase.value = "";
        elements.acknowledge.checked = false;
        updateDeleteAvailability();
        showStatus("Sign-in verified. Review the selected account and deletion consequences before continuing.", "success");
        document.querySelector("#confirmation-title")?.focus();
    } catch (error) {
        if (error instanceof DeletionWorkflowError && error.code === "account-status-unknown") {
            signInUncertain = true;
            if (auth.currentUser) await safeSignOut();
        }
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
        elements.confirmationPanel.hidden = true;
        elements.signInPanel.hidden = true;
        elements.completionPanel.hidden = false;
        elements.appleFollowUp.hidden = !result.appleRevocationPending;
        showStatus("Account deletion completed.", "success");
        document.querySelector("#completion-title")?.focus();
    } catch (error) {
        if (error instanceof DeletionWorkflowError && error.preparationCompleted) {
            await resetToSignIn();
            showStatus("Sign in again with the same account and retry.", "error");
        } else {
            elements.acknowledge.checked = false;
            elements.deletePhrase.value = "";
            elements.useDifferentAccount.textContent = workflow.recoveryPending ? "Sign in again" : "Use a different account";
            showStatus(messageForError(error), "error", error);
            if (!workflow.hasVerifiedSession || error?.status === 401 || error?.code === "sign-in-required") {
                await resetToSignIn();
            } else if (!workflow.recoveryPending) {
                void showMembership();
            }
        }
    } finally {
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
    return elements.acknowledge.checked && elements.deletePhrase.value.trim() === "DELETE";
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
    if (seconds) cooldownTimer = setTimeout(updateDeleteAvailability, 1000);
}

function setBusy(busy) {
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
    }
}

function disableInteractiveControls() {
    elements.googleSignIn.disabled = true;
    elements.appleSignIn.disabled = true;
    elements.acknowledge.disabled = true;
    elements.deletePhrase.disabled = true;
    elements.deleteAccount.disabled = true;
    elements.useDifferentAccount.disabled = true;
}

function showStatus(message, kind = "info", outcome = null) {
    if (workflow.preparationRecorded) {
        message = "Your request was recorded. Deletion of your original account is still unconfirmed. " + message;
    } else if (workflow.recoveryPending) {
        message = "We cannot confirm deletion of your original account. " + message;
    }
    if (workflow.appleRevocationPending || outcome?.appleRevocationPending === true) {
        message += " If MahjongLeh is still connected after deletion, remove it in your Apple Account settings.";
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
    elements.status.scrollIntoView?.({ block: "nearest" });
}

function messageForError(error) {
    if (error instanceof DeletionWorkflowError) {
        if (error.code === "login-stale") {
            return "Your sign-in is too old. Sign in again with the same account and review the deletion request.";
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
            return "We could not verify whether this account was already linked to MahjongLeh. Contact support for help with sign-in before retrying.";
        }
        if (error.code === "new-account-cleanup-failed") {
            return "This provider was not linked to an existing MahjongLeh account, and the new empty sign-in account could not be cleaned up automatically. Contact PlayLeh support before retrying.";
        }
        if (error.code === "session-changed" || error.code === "sign-in-required") {
            return "The in-memory sign-in changed. Sign in again before retrying.";
        }
        if (error.code === "preparation-unknown" || error.code === "request-timeout") {
            return "We lost contact with the deletion service. Some steps may already be complete. Retry with the same account.";
        }
        if (error.code === "backend-rejected") {
            if (error.status === 401) {
                return "We could not verify your sign-in. Sign in again before retrying.";
            }
            if (error.status === 403) {
                return "We could not verify this request. Contact support for help with this error.";
            }
            if (error.status === 429 || error.status === 503) {
                const reason = error.status === 429 ? "Too many attempts." : "Some deletion steps may already be complete.";
                return reason + " Retry with the same account when the button is available.";
            }
            return "Some steps may already be complete. Retry with the same account or contact support.";
        }
    }
    const code = typeof error?.code === "string" ? error.code : "";
    if (code === "auth/user-cancelled") {
        return "Sign-in was canceled.";
    }
    if (code === "auth/popup-blocked") {
        return "The browser blocked the sign-in window. Allow pop-ups for playleh.com and retry.";
    }
    if (code === "auth/account-exists-with-different-credential") {
        return "That account is linked through a different provider. Try the Apple or Google method originally used in MahjongLeh.";
    }
    if (code === "auth/network-request-failed") {
        return "The sign-in service is temporarily unreachable. Please check your connection and retry.";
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
    return "The account operation could not be completed. Please retry with the same account or contact support.";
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
