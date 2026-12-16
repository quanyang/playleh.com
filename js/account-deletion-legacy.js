/* Loaded with `nomodule`, so only browsers too old for ES modules run it — exactly the browsers
   that can never run the deletion flow. Without it they would sit on a page of permanently
   disabled buttons with no explanation. Deliberately ES5: no let/const, no arrow functions. */
(function () {
    var status = document.querySelector("#status");
    if (status != null) {
        status.textContent = "Use Options in MahjongLeh or email contact@playleh.com to request deletion.";
        status.className = "status status-error";
        status.hidden = false;
    }
})();
