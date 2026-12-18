// Dedicated public Web registration from #25. Auth is in memory only.
// Restrict the browser key and authorize the site before publishing.
const firebaseConfig = {
    apiKey: "AIzaSyD4THOW_CMEpEK2qKZXaWMTFXdYiv_cZ-g",
    authDomain: "mahjongleh-433ce.firebaseapp.com",
    projectId: "mahjongleh-433ce",
    appId: "1:822092511461:web:809906a12d0877cceabc0c",
};

function statusMessage(text) {
    const status = document.querySelector("#status");
    if (status) {
        status.textContent = text;
        status.className = "status";
        status.hidden = false;
    }
}

function reportLoadFailure() {
    statusMessage("Secure sign-in is unavailable. Try again later. Guests can delete their account in MahjongLeh.");
}

if (window.self !== window.top) {
    statusMessage("For your protection, open playleh.com/account-deletion.html directly.");
} else if (window.navigator?.standalone === true) {
    // Firebase opens a detached window in iOS standalone mode. Closing it
    // without a result can leave the sign-in promise pending indefinitely.
    statusMessage("Open https://playleh.com/account-deletion.html in Safari to sign in. Guests can use the steps above.");
} else {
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
