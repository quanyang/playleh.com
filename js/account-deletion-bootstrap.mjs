// A separately reviewed release may supply the dedicated public Web registration.
// Keep the request and billing instructions available before enabling self-service.
const firebaseConfig = null;

function statusMessage(text) {
    const status = document.querySelector("#status");
    if (status) {
        status.textContent = text;
        status.className = "status";
        status.hidden = false;
    }
}

function reportLoadFailure() {
    statusMessage("Secure sign-in is unavailable. Use Options in MahjongLeh or email PlayLeh below.");
}

if (window.self !== window.top) {
    statusMessage("For your protection, open playleh.com/account-deletion.html directly.");
} else if (firebaseConfig !== null) {
    // Load no remote SDK until the site, frame and reviewed configuration are eligible.
    import("./account-deletion-controller.mjs").then(function (module) {
        if (!module.deletionEndpointFor(window.location)) {
            reportLoadFailure();
            return;
        }
        return import("./account-deletion.mjs").then(function (page) {
            return page.start(firebaseConfig);
        });
    }).catch(reportLoadFailure);
}
