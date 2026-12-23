/* Full-page intro: plays on every load, auto-disappears, skippable. */
(function () {
  "use strict";
  var overlay = document.getElementById("intro-overlay");
  if (!overlay) return;
  var reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var saveData = navigator.connection && navigator.connection.saveData;
  if (reduced || saveData || window.location.hash === "#join") { overlay.remove(); return; }
  try { window.localStorage.removeItem("mt:intro-seen:v1"); } catch (e) {}
  document.body.classList.add("intro-lock");
  var done = false;
  function finish() {
    if (done) return; done = true;
    var skip = overlay.querySelector(".mt-btn--skip");
    if (skip && !skip.hidden) skip.click();
    overlay.classList.add("done");
    document.body.classList.remove("intro-lock");
    setTimeout(function () { overlay.remove(); }, 700);
  }
  document.getElementById("intro-skip").addEventListener("click", finish);
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") finish(); });
  var stage = document.getElementById("mt-stage");
  if (stage) stage.addEventListener("mt:settled", function () { setTimeout(finish, 400); });
  setTimeout(finish, 7500); // cinematic, then the page opens
})();

/* Progressive enhancement only: without this file the native form POSTs to
   /waitlist-api.php and the server answers with a 303 receipt. */
(function () {
  "use strict";
  var form = document.getElementById("waitlist-form");
  if (!form || !window.fetch) return;
  form.noValidate = true; // JS shows the exact inline messages; native validation stays for no-JS.

  var email = document.getElementById("email");
  var consent = document.getElementById("launch-consent");
  var emailError = document.getElementById("email-error");
  var consentError = document.getElementById("consent-error");
  var status = document.getElementById("form-status");
  var handoff = document.getElementById("handoff");
  var openAgain = document.getElementById("open-whatsapp-again");
  var stayHere = document.getElementById("stay-here");
  var buttons = Array.prototype.slice.call(form.querySelectorAll('button[type="submit"]'));
  var sending = false;
  var redirectTimer = null;
  var cooldownTimer = null;

  var MSG = {
    invalidEmail: "Check your email address. It looks like something’s missing.",
    noConsent: "Please tick the box so we can email you at launch.",
    sending: "Saving your spot…",
    saved: "You’re on the list. We’ll send the link here.",
    opening: "Opening the community invite…",
    uncertain: "We couldn’t confirm that save. Your email is still here. Try again.",
    rateLimited: "Please wait a moment, then try again."
  };

  function showError(el, input, msg) {
    el.textContent = msg; el.hidden = false;
    if (input) input.setAttribute("aria-invalid", "true");
  }
  function clearError(el, input) {
    el.textContent = ""; el.hidden = true;
    if (input) input.removeAttribute("aria-invalid");
  }
  function showStatus(msg, kind) {
    status.textContent = msg; status.hidden = false;
    status.setAttribute("data-kind", kind || "info");
  }
  function setBusy(busy, activeBtn) {
    buttons.forEach(function (b) {
      b.disabled = busy;
      if (busy && b === activeBtn) { b.dataset.label = b.textContent; b.textContent = MSG.sending; }
      if (!busy && b.dataset.label) { b.textContent = b.dataset.label; delete b.dataset.label; }
    });
  }
  function validEmail(v) {
    v = v.trim();
    if (!v || v.length > 254 || /\s/.test(v)) return false;
    var at = v.lastIndexOf("@");
    if (at < 1 || at > 64) return false;
    var domain = v.slice(at + 1);
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) && domain.indexOf("..") === -1;
  }

  email.addEventListener("input", function () { clearError(emailError, email); });
  consent.addEventListener("change", function () { clearError(consentError, null); });

  stayHere.addEventListener("click", function () {
    if (redirectTimer) { clearTimeout(redirectTimer); redirectTimer = null; }
    showStatus(MSG.saved + " Use “Open WhatsApp again” whenever you’re ready, or stay here.", "info");
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (sending) return;
    var submitter = event.submitter || document.activeElement;
    var intent = (submitter && submitter.getAttribute("data-intent")) || "email";
    if (intent !== "whatsapp") intent = "email"; // Enter / no explicit choice defaults to email-only.

    clearError(emailError, email); clearError(consentError, null);
    handoff.hidden = true;
    if (!validEmail(email.value)) {
      showError(emailError, email, MSG.invalidEmail); email.focus(); return;
    }
    if (!consent.checked) {
      showError(consentError, null, MSG.noConsent); consent.focus(); return;
    }

    sending = true;
    setBusy(true, submitter && submitter.tagName === "BUTTON" ? submitter : null);
    showStatus(MSG.sending, "info");

    var controller = window.AbortController ? new AbortController() : null;
    var timeout = controller ? setTimeout(function () { controller.abort(); }, 15000) : null;

    fetch("/waitlist-api.php", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      credentials: "same-origin",
      referrerPolicy: "no-referrer",
      signal: controller ? controller.signal : undefined,
      body: JSON.stringify({
        name: (document.getElementById("name") || {}).value || "",
        goal: (document.getElementById("goal") || {}).value || "",
        about: (document.getElementById("about") || {}).value || "",
        email: email.value.trim(),
        launch_consent: true,
        intent: intent,
        campaign: "comeback",
        website: (document.getElementById("website") || {}).value || ""
      })
    }).then(function (res) {
      if (timeout) clearTimeout(timeout);
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { status: res.status, data: data, retryAfter: res.headers.get("Retry-After") };
      });
    }).then(function (r) {
      sending = false;
      if (r.status >= 200 && r.status < 300 && r.data && r.data.ok) {
        // Saved (a safe repeat looks identical). Email stays out of the URL.
        if (intent === "whatsapp" && r.data.whatsapp_url) {
          showStatus(MSG.saved + " " + MSG.opening, "info");
          openAgain.href = r.data.whatsapp_url;
          handoff.hidden = false;
          setBusy(false);
          redirectTimer = setTimeout(function () {
            window.location.assign(r.data.whatsapp_url); // same tab, after save commit
          }, 1200);
        } else {
          showStatus(MSG.saved, "info");
          setBusy(false);
          buttons.forEach(function (b) { b.disabled = true; });
        }
        return;
      }
      setBusy(false);
      if (r.status === 422 && r.data && r.data.error === "invalid_email") {
        showError(emailError, email, MSG.invalidEmail); status.hidden = true; email.focus();
      } else if (r.status === 422 && r.data && r.data.error === "consent_required") {
        showError(consentError, null, MSG.noConsent); status.hidden = true; consent.focus();
      } else if (r.status === 429) {
        var wait = parseInt(r.retryAfter || (r.data && r.data.retry_after) || "30", 10);
        if (!(wait > 0)) wait = 30;
        showStatus(MSG.rateLimited, "error");
        buttons.forEach(function (b) { b.disabled = true; });
        cooldownTimer = setTimeout(function () {
          buttons.forEach(function (b) { b.disabled = false; });
        }, Math.min(wait, 600) * 1000);
      } else {
        // 503 / unexpected: commit is uncertain, keep the typed email, no redirect.
        showStatus(MSG.uncertain, "error");
      }
    }).catch(function () {
      if (timeout) clearTimeout(timeout);
      sending = false;
      setBusy(false);
      showStatus(MSG.uncertain, "error"); // lost connection: retain text, retry manually
    });
  });
})();
