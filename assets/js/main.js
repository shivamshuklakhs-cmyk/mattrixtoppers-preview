/* MattrixToppers waitlist v3 — settled page.
   Film lives in assets/js/film.js (window.MTFilm); this file owns the page,
   gift line, 2-step form, consented draft and submission.
   Without JS the native form POSTs to /waitlist-api.php with both steps visible. */
(function () {
  "use strict";

  var CONSENT_VERSION = "2026-12-24-v3";

  function fetchJSON(url, options, timeoutMs) {
    options = options || {};
    options.credentials = "same-origin";
    options.referrerPolicy = "no-referrer";
    options.headers = options.headers || {};
    options.headers["Accept"] = "application/json";
    var controller = window.AbortController ? new AbortController() : null;
    var timer = null;
    if (controller) {
      options.signal = controller.signal;
      timer = setTimeout(function () { controller.abort(); }, timeoutMs || 15000);
    }
    return fetch(url, options).then(function (res) {
      if (timer) clearTimeout(timer);
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { status: res.status, ok: res.ok, data: data || {},
                 retryAfter: res.headers.get("Retry-After") };
      });
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  /* ---------- Replay with sound (permanent) ---------- */
  var replayBtn = document.getElementById("replay-film");
  var filmNote = document.getElementById("film-note");
  if (replayBtn) {
    replayBtn.addEventListener("click", function () {
      if (window.MTFilm && typeof window.MTFilm.replay === "function") {
        if (filmNote) filmNote.hidden = true;
        try { window.MTFilm.replay(); } catch (e) { /* film lane owns failures */ }
      } else if (filmNote) {
        filmNote.textContent = "The film isn’t available right now. The waitlist below still works.";
        filmNote.hidden = false;
      }
    });
  }

  /* ---------- Gift line: only when the server says the window is active ---------- */
  var giftLine = document.getElementById("gift-line");
  if (giftLine && window.fetch) {
    fetchJSON("/waitlist-api.php?campaign=1", { method: "GET" }, 10000)
      .then(function (r) {
        if (!r.ok) return;
        var c = (r.data && (r.data.campaign || r.data)) || {};
        var active = c.active === true || c.is_active === true || c.gift_active === true;
        var endRaw = c.ends_at_ist || c.ends_at || c.end_at || c.closes_at || c.end || c.expires_at;
        if (!active || !endRaw) return;
        var end = new Date(endRaw);
        if (isNaN(end.getTime()) || end.getTime() <= Date.now()) return;
        var when;
        try {
          when = new Intl.DateTimeFormat("en-IN", {
            timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric",
            hour: "numeric", minute: "2-digit", hour12: true
          }).format(end);
        } catch (e) { return; }
        giftLine.textContent = "Join by " + when +
          " IST and open one of three free student packs. Yours is a surprise.";
        giftLine.hidden = false;
        var msLeft = end.getTime() - Date.now();
        if (msLeft < 2147483647) {
          setTimeout(function () { giftLine.hidden = true; giftLine.textContent = ""; }, msLeft);
        }
      })
      .catch(function () { /* no gift line unless eligibility is established */ });
  }

  /* ---------- Form ---------- */
  var form = document.getElementById("waitlist-form");
  if (!form || !window.fetch) return;
  form.noValidate = true; // JS shows exact inline messages; native validation stays for no-JS.

  function $(id) { return document.getElementById(id); }
  var step1 = $("step-1"), step2 = $("step-2");
  var email = $("email"), phone = $("phone"), countryCode = $("country-code");
  var adult = $("adult"), draftSwitch = $("draft-switch");
  var emailError = $("email-error"), phoneError = $("phone-error"), adultError = $("adult-error");
  var draftError = $("draft-error"), draftStatus = $("draft-status"),
      draftStatusText = $("draft-status-text"), deleteDraftBtn = $("delete-draft");
  var status = $("form-status");
  var receipt = $("receipt"), receiptHeading = $("receipt-heading"), receiptText = $("receipt-text");
  var giftEnvelope = $("gift-envelope"), giftLink = $("gift-link");
  var waOpening = $("wa-opening"), waOpenNow = $("wa-open-now"), waStay = $("wa-stay");
  var receiptWa = $("receipt-wa"), receiptWaLink = $("receipt-wa-link");
  var submitButtons = Array.prototype.slice.call(form.querySelectorAll('button[type="submit"]'));

  var MSG = {
    invalidEmail: "Check your email address. It looks like something’s missing.",
    invalidPhone: "Check the phone number, or clear it — it’s optional.",
    adultRequired: "Please confirm you’re 14 or older to join this waitlist.",
    draftSaveFailed: "We couldn’t save your draft, so nothing was saved. You can keep going without saving.",
    draftDeleteFailed: "We couldn’t delete your draft just now. Try “Delete draft” again.",
    saving: "Saving your place…",
    uncertain: "We couldn’t confirm that save. Your answers are still here. Try again.",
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

  function validEmail(v) {
    v = v.trim();
    if (!v || v.length > 254 || /\s/.test(v)) return false;
    var at = v.lastIndexOf("@");
    if (at < 1 || at > 64) return false;
    var domain = v.slice(at + 1);
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) && domain.indexOf("..") === -1;
  }
  function phoneDigits() {
    var d = phone.value.replace(/\D/g, "");
    if (d.length > 10 && d.charAt(0) === "0") d = d.slice(1);
    return d;
  }
  function validPhone() {
    if (!phone.value.trim()) return false;
    var d = phoneDigits();
    var cc = countryCode.value.replace(/\D/g, "");
    if (countryCode.value === "+91") return /^[6-9]\d{9}$/.test(d);
    return d.length >= 6 && d.length <= 14 && (cc.length + d.length) >= 8 &&
           (cc.length + d.length) <= 15;
  }
  function phoneE164() { return countryCode.value + phoneDigits(); }

  /* ----- Step navigation (values are kept; nothing is sent on Continue) ----- */
  var currentStep = 1;
  function showStep(n, focusEl) {
    currentStep = n;
    step1.hidden = n !== 1;
    step2.hidden = n !== 2;
    if (focusEl) focusEl.focus();
  }
  showStep(1);

  function validateStep1() {
    clearError(emailError, email);
    clearError(phoneError, phone);
    clearError(adultError, null);
    if (!validEmail(email.value)) {
      showError(emailError, email, MSG.invalidEmail); email.focus(); return false;
    }
    if (phone.value.trim() && !validPhone()) {
      showError(phoneError, phone, MSG.invalidPhone); phone.focus(); return false;
    }
    if (!adult.checked) {
      showError(adultError, null, MSG.adultRequired); adult.focus(); return false;
    }
    return true;
  }

  $("continue-btn").addEventListener("click", function () {
    if (validateStep1()) showStep(2, $("name"));
  });
  $("continue-without-saving").addEventListener("click", function () {
    if (draftSwitch.checked) {
      draftSwitch.checked = false;
      onDraftSwitchChange();
    }
    if (validateStep1()) showStep(2, $("name"));
  });
  $("back-btn").addEventListener("click", function () { showStep(1, email); });

  email.addEventListener("input", function () { clearError(emailError, email); scheduleDraftSave(); });
  phone.addEventListener("input", function () { clearError(phoneError, phone); scheduleDraftSave(); });
  countryCode.addEventListener("change", scheduleDraftSave);
  adult.addEventListener("change", function () {
    clearError(adultError, null); scheduleDraftSave();
  });

  /* ----- Consented draft: adult + switch ON + one complete valid contact,
           saved once after 800ms idle. No keystroke stream, no blur upload. ----- */
  var draftTimer = null;
  var draftGeneration = 0;      // bumped on switch-off/delete/submit: late writes are dropped + cleaned
  var draftSaved = false;
  var draftPossiblySaved = false; // a POST was sent and may have committed
  var draftInFlight = false;
  var lastSavedSignature = null;

  function draftContact() {
    if (validEmail(email.value)) return { email: email.value.trim() };
    if (validPhone()) return { phone: phoneE164(), country_code: countryCode.value };
    return null;
  }
  function draftEligible() {
    return adult.checked && draftSwitch.checked && !!draftContact();
  }
  function setDraftIndicator(saved, text) {
    draftSaved = saved;
    draftStatus.hidden = !saved;
    if (saved && text) draftStatusText.textContent = text;
  }

  function scheduleDraftSave() {
    if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
    if (!draftEligible()) return;
    var contact = draftContact();
    var signature = JSON.stringify(contact);
    if (signature === lastSavedSignature && draftSaved) return;
    draftTimer = setTimeout(function () { draftTimer = null; saveDraft(); }, 800);
  }

  function saveDraft() {
    if (!draftEligible() || draftInFlight) { scheduleDraftSave(); return; }
    var contact = draftContact();
    var signature = JSON.stringify(contact);
    if (signature === lastSavedSignature && draftSaved) return;
    var generation = draftGeneration;
    draftInFlight = true;
    draftPossiblySaved = true;
    clearError(draftError, null);
    var payload = {
      action: "save",
      adult_consent: 1,
      draft_optin: 1,
      consent_version: CONSENT_VERSION
    };
    if (contact.email) payload.email = contact.email;
    if (contact.phone) { payload.phone = contact.phone; payload.country_code = contact.country_code; }

    fetchJSON("/draft-api.php", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (r) {
      draftInFlight = false;
      if (generation !== draftGeneration) {
        // Switched off / deleted / submitted while saving: remove whatever landed.
        if (!draftSwitch.checked) deleteDraftRequest();
        return;
      }
      if (r.ok && r.data.ok !== false) {
        lastSavedSignature = signature;
        setDraftIndicator(true, "Draft saved. You can finish here within 24 hours.");
        scheduleDraftSave(); // contact may have changed during the save
      } else {
        showError(draftError, null, MSG.draftSaveFailed);
      }
    }).catch(function () {
      draftInFlight = false;
      if (generation !== draftGeneration) {
        if (!draftSwitch.checked) deleteDraftRequest();
        return;
      }
      showError(draftError, null, MSG.draftSaveFailed);
    });
  }

  function deleteDraftRequest() {
    return fetchJSON("/draft-api.php", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete" })
    });
  }

  function deleteDraft() {
    if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
    draftGeneration++;
    if (!draftSaved && !draftPossiblySaved && !draftInFlight) {
      setDraftIndicator(false); lastSavedSignature = null; return;
    }
    deleteDraftBtn.disabled = true;
    var label = deleteDraftBtn.textContent;
    deleteDraftBtn.textContent = "Deleting…";
    deleteDraftRequest().then(function (r) {
      deleteDraftBtn.disabled = false;
      deleteDraftBtn.textContent = label;
      if (r.ok && r.data.ok !== false) {
        draftPossiblySaved = false;
        lastSavedSignature = null;
        setDraftIndicator(false);
        clearError(draftError, null);
      } else {
        showError(draftError, null, MSG.draftDeleteFailed);
      }
    }).catch(function () {
      deleteDraftBtn.disabled = false;
      deleteDraftBtn.textContent = label;
      showError(draftError, null, MSG.draftDeleteFailed);
    });
  }

  function onDraftSwitchChange() {
    draftSwitch.setAttribute("aria-checked", draftSwitch.checked ? "true" : "false");
    if (draftSwitch.checked) {
      scheduleDraftSave();
    } else {
      deleteDraft(); // turning the switch off deletes the saved draft
    }
  }
  draftSwitch.addEventListener("change", onDraftSwitchChange);
  deleteDraftBtn.addEventListener("click", function () {
    if (draftSwitch.checked) {
      draftSwitch.checked = false;
      draftSwitch.setAttribute("aria-checked", "false");
    }
    deleteDraft();
  });

  /* ----- Resume a saved draft on this device (raw contact never shown in the banner) ----- */
  var resumeData = null;
  fetchJSON("/draft-api.php", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "resume" })
  }, 10000).then(function (r) {
    var d = r.data && (r.data.draft || r.data);
    if (r.ok && d && (d.email || d.phone)) {
      resumeData = d;
      $("draft-resume").hidden = false;
    }
  }).catch(function () { /* no draft endpoint / no draft: stay silent */ });

  $("delete-draft-resume").addEventListener("click", function () {
    resumeData = null;
    $("draft-resume").hidden = true;
    draftPossiblySaved = true;
    deleteDraft();
  });

  $("resume-draft").addEventListener("click", function () {
    if (!resumeData) return;
    if (resumeData.email) email.value = resumeData.email;
    if (resumeData.phone) {
      var full = String(resumeData.phone);
      var cc = resumeData.country_code || null;
      if (!cc) { // stored E.164: match the longest country-code option that prefixes it
        var options = Array.prototype.map.call(countryCode.options, function (o) { return o.value; });
        options.sort(function (a, b) { return b.length - a.length; });
        for (var i = 0; i < options.length; i++) {
          if (full.indexOf(options[i]) === 0) { cc = options[i]; break; }
        }
        cc = cc || "+91";
      }
      countryCode.value = cc;
      phone.value = full.indexOf(cc) === 0 ? full.slice(cc.length) : full;
    }
    adult.checked = true; // affirmation was given when the draft was saved
    draftSwitch.checked = true;
    draftSwitch.setAttribute("aria-checked", "true");
    var contact = draftContact();
    lastSavedSignature = contact ? JSON.stringify(contact) : null;
    draftPossiblySaved = true;
    setDraftIndicator(true, "Draft saved. You can finish here within 24 hours.");
    $("draft-resume").hidden = true;
    showStep(1, email);
  });

  /* ----- Step 2 helpers ----- */
  var about = $("about"), aboutCount = $("about-count");
  about.addEventListener("input", function () {
    aboutCount.textContent = about.value.length + " / 300";
  });
  var goal = $("goal"), goalFiguring = $("goal-figuring");
  goalFiguring.addEventListener("change", function () {
    goal.disabled = goalFiguring.checked;
  });

  /* ----- Submit ----- */
  var sending = false;
  var redirectTimer = null;
  var idempotencyKey = null;
  var idempotencySignature = null;

  function makeKey() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return "mt-" + Date.now().toString(36) + "-" +
      Math.floor(Math.random() * 1e9).toString(36);
  }
  function safeHttpsUrl(u) {
    if (!u || typeof u !== "string") return null;
    try {
      var parsed = new URL(u, window.location.origin);
      // Same-origin paths (gift pack) are fine on any scheme; off-site must be https.
      if (parsed.origin === window.location.origin) return parsed.href;
      return parsed.protocol === "https:" ? parsed.href : null;
    } catch (e) { return null; }
  }
  function setBusy(busy, activeBtn) {
    submitButtons.forEach(function (b) {
      b.disabled = busy;
      if (busy && b === activeBtn) { b.dataset.label = b.textContent; b.textContent = MSG.saving; }
      if (!busy && b.dataset.label) { b.textContent = b.dataset.label; delete b.dataset.label; }
    });
  }

  function showReceipt(data, intent, launchConsent) {
    form.hidden = true;
    receipt.hidden = false;
    receiptText.textContent = launchConsent
      ? "Your place is saved. We’ll email you once when MattrixToppers launches."
      : "Your place is saved. You didn’t ask for a launch email, so we won’t send one.";

    var giftUrl = safeHttpsUrl(data.gift_url || data.envelope_url ||
      (data.gift && (data.gift.url || data.gift.envelope_url)));
    if (giftUrl) {
      giftLink.href = giftUrl;
      giftEnvelope.hidden = false;
    }

    var waUrl = safeHttpsUrl(data.whatsapp_url);
    if (waUrl) {
      receiptWaLink.href = waUrl;
      receiptWa.hidden = false;
    }
    receiptHeading.focus();

    if (intent === "whatsapp") {
      if (waUrl) {
        waOpenNow.href = waUrl;
        waOpening.hidden = false;
        redirectTimer = setTimeout(function () {
          window.location.assign(waUrl); // same tab, only after the save committed
        }, 1800);
      } else {
        receiptText.textContent +=
          " The WhatsApp invite isn’t available right now, but your place is saved.";
      }
    }
  }

  waStay.addEventListener("click", function () {
    if (redirectTimer) { clearTimeout(redirectTimer); redirectTimer = null; }
    waOpening.hidden = true;
    receiptHeading.focus();
  });

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    // Enter on step 1 continues; it never submits past step 2.
    if (currentStep === 1) {
      if (validateStep1()) showStep(2, $("name"));
      return;
    }
    if (sending) return;
    var submitter = event.submitter || document.activeElement;
    var intent = (submitter && submitter.getAttribute("data-intent")) || "email";
    if (intent !== "whatsapp") intent = "email"; // Enter defaults to staying here.

    if (!validateStep1()) { showStep(1); return; }
    status.hidden = true;

    var preferenceEl = form.querySelector('input[name="preference"]:checked');
    var launchConsent = $("launch-consent").checked;
    var payload = {
      name: $("name").value.trim(),
      goal: goalFiguring.checked ? "I’m figuring it out" : goal.value.trim(),
      about: about.value.trim(),
      email: email.value.trim(),
      preference: preferenceEl ? preferenceEl.value : "",
      launch_consent: launchConsent ? 1 : 0,
      adult_consent: 1,
      intent: intent,
      campaign: "comeback",
      consent_version: CONSENT_VERSION,
      website: ($("website") || {}).value || ""
      // Phone is draft-only: it is deliberately not sent on completion.
    };
    var signature = JSON.stringify(payload);
    if (!idempotencyKey || signature !== idempotencySignature) {
      idempotencyKey = makeKey();
      idempotencySignature = signature;
    }
    payload.idempotency_key = idempotencyKey;

    sending = true;
    setBusy(true, submitter && submitter.tagName === "BUTTON" ? submitter : null);
    showStatus(MSG.saving, "info");

    fetchJSON("/waitlist-api.php", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (r) {
      sending = false;
      if (r.status >= 200 && r.status < 300 && r.data && r.data.ok) {
        if (draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
        draftGeneration++;
        setBusy(false);
        showReceipt(r.data, intent, launchConsent);
        return;
      }
      setBusy(false);
      var err = r.data && r.data.error;
      if (r.status === 422 && err === "invalid_email") {
        showStep(1);
        showError(emailError, email, MSG.invalidEmail); status.hidden = true; email.focus();
      } else if (r.status === 422 && (err === "adult_required" || err === "consent_required")) {
        showStep(1);
        showError(adultError, null, MSG.adultRequired); status.hidden = true; adult.focus();
      } else if (r.status === 422 && err === "invalid_phone") {
        showStep(1);
        showError(phoneError, phone, MSG.invalidPhone); status.hidden = true; phone.focus();
      } else if (r.status === 429) {
        var wait = parseInt(r.retryAfter || (r.data && r.data.retry_after) || "30", 10);
        if (!(wait > 0)) wait = 30;
        showStatus(MSG.rateLimited, "error");
        submitButtons.forEach(function (b) { b.disabled = true; });
        setTimeout(function () {
          if (!receipt.hidden) return;
          submitButtons.forEach(function (b) { b.disabled = false; });
        }, Math.min(wait, 600) * 1000);
      } else if (r.data && typeof r.data.message === "string" && r.data.message) {
        showStatus(r.data.message, "error"); // values kept for retry
      } else {
        showStatus(MSG.uncertain, "error");
      }
    }).catch(function () {
      sending = false;
      setBusy(false);
      showStatus(MSG.uncertain, "error"); // offline/uncertain: keep values, manual retry
    });
  });
})();
