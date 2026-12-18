import { initializeApp } from "https://www.gstatic.com/firebasejs/12.16.0/firebase-app.js";
import {
    GoogleAuthProvider,
    OAuthProvider,
    deleteUser,
    getAdditionalUserInfo,
    initializeAuth,
    browserPopupRedirectResolver,
    getIdToken,
    inMemoryPersistence,
    revokeAccessToken,
    signInWithPopup,
    signOut,
} from "https://www.gstatic.com/firebasejs/12.16.0/firebase-auth.js";

import {
    DeletionWorkflowError,
    createDeletionWorkflow,
    deletionEndpointFor,
    diagnosticCodeFor,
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
        enableSignIn();
        auth.onAuthStateChanged(user => {
            if (lookup && lookup.user !== user) clearMembership();
        });
        window.addEventListener("pagehide", clearMembership);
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
        return getIdToken(session.user, true);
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
    elements.signInPanel.hidden = true;
    showStatus(
        (cleanupConfirmed
            ? "We removed the empty account created by this sign-in. "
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
        showStatus("Account ownership verified. Review the deletion consequences before continuing.", "success");
        document.querySelector("#confirmation-title")?.focus();
    } catch (error) {
        logLoopbackDiagnostic(error);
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
    if (!elements.acknowledge.checked || elements.deletePhrase.value.trim() !== "DELETE") {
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

function updateDeleteAvailability() {
    elements.deleteAccount.disabled = !workflow.hasVerifiedSession
        || !elements.acknowledge.checked
        || elements.deletePhrase.value.trim() !== "DELETE";
}

function setBusy(busy) {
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
                const seconds = error.retryAfterSeconds;
                if (!seconds) return reason + " Retry with the same account.";
                return reason + " Wait " + seconds + (seconds === 1 ? " second" : " seconds")
                    + " and retry with the same account.";
            }
            return "Some steps may already be complete. Retry with the same account or contact support.";
        }
    }
    const code = typeof error?.code === "string" ? error.code : "";
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request"
        || code === "auth/user-cancelled") {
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

function logLoopbackDiagnostic(error) {
    // Local-debug aid only: never active on the canonical origin, and prints
    // only a validated stable code. Provider messages/customData can contain
    // emails or other account identifiers and must never reach the console.
    const host = window.location.hostname;
    if (host !== "localhost" && host !== "127.0.0.1") {
        return;
    }
    console.error("local-debug failure:", diagnosticCodeFor(error));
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
