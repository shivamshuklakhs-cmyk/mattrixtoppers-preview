/* Receipt page: after a verified native save with WhatsApp intent, open the
   invite in the same tab. "Stay here" cancels; the anchor always works. */
(function () {
  "use strict";
  var link = document.getElementById("open-whatsapp-again");
  var stay = document.getElementById("stay-here");
  var status = document.getElementById("receipt-status");
  if (!link) return;
  var timer = setTimeout(function () { window.location.assign(link.href); }, 1200);
  if (stay) {
    stay.addEventListener("click", function () {
      clearTimeout(timer);
      if (status) status.textContent = "You’re on the list. We’ll send the link here. Use “Open WhatsApp again” whenever you’re ready, or stay here.";
    });
  }
})();
