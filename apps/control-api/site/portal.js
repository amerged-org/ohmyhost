/* Copy explicitly displayed portal values only after a customer action. */
if (location.pathname === "/login/callback")
  history.replaceState(null, "", document.body.dataset.returnPath);
// The authenticated portal releases a bounded receipt. Only the isolated first-party frame handles Google.
function sendGaReceipt(receipt) {
  if (!document.cookie.split(";").some((part) => part.trim() === "omh_ga_conversions=v1.granted"))
    return Promise.resolve();
  return new Promise((resolve) => {
    const frame = document.createElement("iframe");
    const site = "https://ohmyho.st";
    frame.hidden = true;
    frame.referrerPolicy = "no-referrer";
    frame.src = site + "/analytics/conversion-receipt";
    const finish = (queued = false) => {
      globalThis.clearTimeout(timer);
      globalThis.removeEventListener("message", receive);
      // The GA tag may acknowledge before its transport has been dispatched.
      if (!queued) frame.remove();
      resolve();
    };
    const receive = (event) => {
      if (
        event.origin !== site ||
        event.source !== frame.contentWindow ||
        event.data?.version !== 1
      )
        return;
      if (event.data.type === "omh.conversion.ready") {
        if (
          !document.cookie
            .split(";")
            .some((part) => part.trim() === "omh_ga_conversions=v1.granted")
        ) {
          finish();
          return;
        }
        frame.contentWindow.postMessage(
          { type: "omh.conversion.record", version: 1, ...receipt },
          site,
        );
      } else if (
        event.data.type === "omh.conversion.result" &&
        event.data.receipt_id === receipt.receipt_id
      )
        finish(event.data.status === "queued");
    };
    const timer = setTimeout(finish, 12000);
    globalThis.addEventListener("message", receive);
    document.body.append(frame);
  });
}

async function collectMeasurements(mode) {
  const csrf = document.querySelector('input[name="csrf"]')?.value;
  if (!csrf) return;
  const delays = mode === "return" ? [0, 5000, 15000, 30000] : [0, 1500, 5000];
  for (const delay of delays) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const response = await fetch("/portal/measurement", {
      method: "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: { "x-omh-csrf": csrf },
    });
    if (!response.ok) return;
    const { openai, ga, retrySignup, retryPaid } = await response.json();
    for (const event of openai) {
      if (typeof globalThis.oaiq === "function") {
        if (event === "registration_completed")
          globalThis.oaiq("measure", event, { type: "customer_action" });
        if (event === "subscription_created")
          globalThis.oaiq("measure", event, { type: "plan_enrollment" });
      }
    }
    // Resolve or time out the child before another receipt starts; unrelated portal actions never wait.
    for (const receipt of ga) await sendGaReceipt(receipt);
    if (
      !retrySignup &&
      !retryPaid &&
      (mode !== "return" ||
        openai.includes("subscription_created") ||
        ga.some((receipt) => receipt.event === "purchase"))
    )
      return;
  }
}
const measurement = document.body?.dataset?.portalMeasurement;
if (measurement === "once" || measurement === "return") {
  if (measurement === "return" && location.search === "?checkout=subscription_created")
    history.replaceState(null, "", location.pathname);
  void collectMeasurements(measurement).catch(() => {});
}
document.querySelectorAll("[data-copy-target]").forEach((button) => {
  let feedbackTimer;
  let attempt = 0;
  const label = button.querySelector("span");
  const original = label.textContent;
  button.addEventListener("click", async () => {
    const currentAttempt = ++attempt;
    const field = document.getElementById(button.dataset.copyTarget);
    globalThis.clearTimeout(feedbackTimer);
    button.classList.remove("is-copied");
    label.textContent = original;
    try {
      await navigator.clipboard.writeText(field.value);
      if (currentAttempt !== attempt) return;
      // A chip keeps its text and turns its copy icon into a check mark.
      if (button.dataset.copyFeedback === "icon") {
        button.classList.add("is-copied");
        feedbackTimer = setTimeout(() => {
          if (currentAttempt === attempt) button.classList.remove("is-copied");
        }, 2200);
        return;
      }
      const token = button.dataset.copyTarget === "created-token";
      label.textContent = token ? "✓ Copied" : "Copied";
      if (token) button.classList.add("is-copied");
      feedbackTimer = setTimeout(() => {
        if (currentAttempt !== attempt) return;
        label.textContent = original;
        button.classList.remove("is-copied");
      }, 2200);
    } catch {
      if (currentAttempt !== attempt) return;
      if (button.dataset.copyFeedback === "icon") {
        label.textContent = field.value;
        return;
      }
      field.focus();
      field.select();
      label.textContent = "Select and copy";
    }
  });
});

document.querySelectorAll("[data-dialog-target]").forEach((button) => {
  const dialog = document.getElementById(button.dataset.dialogTarget);
  if (!(dialog instanceof globalThis.HTMLDialogElement)) return;
  button.addEventListener("click", () => {
    dialog.showModal();
    history.replaceState(history.state, "", "#" + dialog.id);
  });
  dialog.querySelector("[data-dialog-close]").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    if (location.hash === "#" + dialog.id)
      history.replaceState(history.state, "", location.pathname + location.search);
    button.focus();
  });
});
function openUsageFromLocation() {
  const target = document.getElementById(location.hash.slice(1));
  document.querySelectorAll("dialog.usage-dialog[open]").forEach((dialog) => {
    if (dialog !== target) dialog.close();
  });
  if (
    target instanceof globalThis.HTMLDialogElement &&
    target.classList.contains("usage-dialog") &&
    !target.open
  )
    target.showModal();
}
globalThis.addEventListener("hashchange", openUsageFromLocation);
openUsageFromLocation();
