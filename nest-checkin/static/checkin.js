
//config
const CI_API_URL = "/api/attendees";
const CI_LOG_URL = "/api/log";
const CI_POLL_SECONDS = 4;
const CI_POLL_MS = CI_POLL_SECONDS * 1000;
const CI_MAX_ROWS = 200;
const CI_STAFF_KEY = "ci-staff-name";
const CI_TOAST_MS = 5000;
const CI_ERROR_TOAST_MS = 6000;

const CI_TABS = [
  { key: "all", label: "All" },
  { key: "out", label: "Not checked in" },
  { key: "in", label: "Checked in" },
  { key: "issues", label: "Issues" },
];

const CI_ISSUE_LABELS = {
  checked_in_no_consent: "Checked in without consent form",
  future_dob: "Date of birth is in the future",
  invalid_dob: "Date of birth invalid",
  missing_name: "Name incomplete",
};

const CI_LOG_VERBS = {
  checkin: "checked in",
  checkout: "checked out",
  consent_recorded: "consent recorded for",
};

let ciAttendees = [];
let ciSnapshot = "";
let ciActiveTab = "all";
let ciQuery = "";
let ciOnline = true;
let ciHighlightId = null;
let ciDialogId = null;
let ciUndo = null;
let ciToastTimer = null;
const ciBusy = new Set(); // ids with a request in flight

//helpers
function escapeHtml(text) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(text ?? "").replace(/[&<>"']/g, (char) => entities[char]);
}

// lowercase, strip accents/macrons, drop punctuation: "Tāne" ~ "tane", "O'Brien" ~ "obrien"
function normalizeText(text) {
  return (text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’`.\-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function fullName(person) {
  return `${person.first_name} ${person.last_name}`.trim() || "(no name)";
}

function plural(count, word) {
  return `${count} ${word}${count !== 1 ? "s" : ""}`;
}

// every typed word has to match somewhere in the name, in either order
function matchesQuery(person, query) {
  if (!query) return true;
  const haystack =
    normalizeText(`${person.first_name} ${person.last_name}`) + " " +
    normalizeText(`${person.last_name} ${person.first_name}`);
  return normalizeText(query).split(" ").every((word) => haystack.includes(word));
}

function findAttendee(id) {
  return ciAttendees.find((p) => p.id === id);
}

function readStaffName() {
  try {
    return localStorage.getItem(CI_STAFF_KEY) || "";
  } catch {
    return "";
  }
}

function writeStaffName(name) {
  try {
    localStorage.setItem(CI_STAFF_KEY, name);
  } catch {
  }
}

function getVisibleAttendees() {
  let rows = ciAttendees.filter((p) => matchesQuery(p, ciQuery));
  if (ciActiveTab === "out") rows = rows.filter((p) => !p.checked_in);
  if (ciActiveTab === "in") rows = rows.filter((p) => p.checked_in);
  if (ciActiveTab === "issues") rows = rows.filter((p) => p.issues.length > 0);
  return rows;
}

function countForTab(key) {
  if (key === "out") return ciAttendees.filter((p) => !p.checked_in).length;
  if (key === "in") return ciAttendees.filter((p) => p.checked_in).length;
  if (key === "issues") return ciAttendees.filter((p) => p.issues.length > 0).length;
  return ciAttendees.length;
}

//fetch
// never throws on an HTTP error like 409, only when the server can't be reached
async function apiRequest(url, options) {
  const res = await fetch(url, options);
  let data = {};
  try {
    data = await res.json();
  } catch {
  }
  return { ok: res.ok, status: res.status, data };
}

//render
function renderOffline() {
  document.getElementById("ci-offline").style.display = ciOnline ? "none" : "block";
}

function renderCounts() {
  const registered = ciAttendees.length;
  const checkedIn = ciAttendees.filter((p) => p.checked_in).length;
  document.getElementById("ci-checked").textContent = checkedIn;
  document.getElementById("ci-registered").textContent = registered;
  document.getElementById("ci-fill").style.width =
    registered ? `${(checkedIn / registered) * 100}%` : "0";
}

function renderTabs() {
  const tabsEl = document.getElementById("ci-tabs");
  tabsEl.innerHTML = "";
  CI_TABS.forEach(({ key, label }) => {
    const btn = document.createElement("button");
    btn.className = "ci-tab" + (key === ciActiveTab ? " active" : "");
    btn.setAttribute("aria-pressed", key === ciActiveTab);
    btn.innerHTML = `${label}<span class="ci-tab-count">${countForTab(key)}</span>`;
    btn.onclick = () => {
      ciActiveTab = key;
      render();
    };
    tabsEl.appendChild(btn);
  });
}

function renderBanners() {
  const bannersEl = document.getElementById("ci-banners");
  const flagged = ciAttendees.filter((p) => p.issues.length > 0);
  const urgent = flagged.filter((p) => p.issues.includes("checked_in_no_consent"));
  const other = flagged.filter((p) => !p.issues.includes("checked_in_no_consent"));

  let html = "";
  if (urgent.length > 0) {
    const names = urgent
      .map((p) => `<button data-action="show-issues">${escapeHtml(fullName(p))}</button>`)
      .join(", ");
    html += `
      <div class="ci-banner bad">
        <b>${plural(urgent.length, "checked-in attendee")} without consent form:</b> ${names}
      </div>
    `;
  }
  if (other.length > 0) {
    html += `
      <div class="ci-banner warn">
        ${plural(other.length, "record")} ${other.length === 1 ? "has" : "have"} data problems (see Issues tab).
      </div>
    `;
  }
  bannersEl.innerHTML = html;
}

function buildBadgeHtml(text, kind = "") {
  return `<span class="ci-badge ${kind}">${escapeHtml(text)}</span>`;
}

function buildBadgesHtml(person) {
  let html = buildBadgeHtml(
    person.checked_in ? "Checked in" : "Not checked in",
    person.checked_in ? "ok" : ""
  );
  if (person.needs_consent) {
    html += person.consent_signed
      ? buildBadgeHtml("Consent ✓", "ok")
      : buildBadgeHtml("No consent form", "bad");
  }
  if (person.duplicate_name) {
    html += buildBadgeHtml("Same name as another attendee", "warn");
  }
  person.issues
    .filter((issue) => issue !== "checked_in_no_consent")
    .forEach((issue) => {
      html += buildBadgeHtml(CI_ISSUE_LABELS[issue] || issue, "warn");
    });
  if (person.issues.includes("checked_in_no_consent")) {
    html += buildBadgeHtml(CI_ISSUE_LABELS.checked_in_no_consent, "bad");
  }
  return html;
}

function buildRowHtml(person) {
  const flagged = person.issues.includes("checked_in_no_consent");
  const busy = ciBusy.has(person.id);
  const action = person.checked_in ? "checkout" : "checkin";

  let meta = `DOB ${person.date_of_birth || "?"}`;
  if (person.age !== null) meta += ` · age ${person.age}`;
  meta += ` · #${person.id}`;
  if (person.last_changed_by && person.last_changed_at) {
    meta += ` · last by ${person.last_changed_by}`;
  }

  return `
    <div class="ci-row${flagged ? " flag" : ""}${ciHighlightId === person.id ? " pulse" : ""}">
      <div class="ci-info">
        <div class="ci-name">${escapeHtml(fullName(person))}</div>
        <div class="ci-meta">${escapeHtml(meta)}</div>
        <div class="ci-badges">${buildBadgesHtml(person)}</div>
      </div>
      <div class="ci-actions">
        <button class="ci-action${person.checked_in ? " out" : ""}"
                data-id="${person.id}"
                data-action="${action}"
                ${busy || !ciOnline ? "disabled" : ""}>
          ${person.checked_in ? "Check out" : "Check in"}
        </button>
        ${flagged ? `<button class="ci-link" data-id="${person.id}" data-action="consent">Record consent received</button>` : ""}
      </div>
    </div>
  `;
}

function renderList() {
  const listEl = document.getElementById("ci-list");
  const rows = getVisibleAttendees();

  if (rows.length === 0) {
    const message = ciQuery
      ? `No one matches “${escapeHtml(ciQuery)}”. Check spelling, or try just the first name.`
      : "Nothing here.";
    listEl.innerHTML = `<div class="ci-empty">${message}</div>`;
    return;
  }

  let html = rows.slice(0, CI_MAX_ROWS).map(buildRowHtml).join("");
  if (rows.length > CI_MAX_ROWS) {
    html += `<div class="ci-empty">Showing ${CI_MAX_ROWS} of ${rows.length}. Keep typing to narrow.</div>`;
  }
  listEl.innerHTML = html;
}

function render() {
  renderOffline();
  renderCounts();
  renderTabs();
  renderBanners();
  renderList();
}

function showToast(message, { isError = false, undo = null } = {}) {
  const toastEl = document.getElementById("ci-toast");
  ciUndo = undo;
  toastEl.className = isError ? "error" : "";
  toastEl.innerHTML = `
    <span>${escapeHtml(message)}</span>
    ${undo ? `<button data-action="undo">Undo</button>` : ""}
  `;
  toastEl.style.display = "flex";
  clearTimeout(ciToastTimer);
  ciToastTimer = setTimeout(() => {
    toastEl.style.display = "none";
  }, isError ? CI_ERROR_TOAST_MS : CI_TOAST_MS);
}

//actions
// action is "checkin", "checkout" or "consent". Resolves true if it worked.
async function changeAttendee(person, action) {
  const staffEl = document.getElementById("ci-staff");
  const staff = staffEl.value.trim();
  if (!staff) {
    staffEl.focus();
    showToast("Enter your name first so changes are traceable.", { isError: true });
    return false;
  }
  if (ciBusy.has(person.id)) return false;

  ciBusy.add(person.id);
  render();
  let succeeded = false;

  try {
    const { ok, status, data } = await apiRequest(`/api/attendees/${person.id}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // expected_checked_in lets the server spot a screen that's out of date
      body: JSON.stringify({
        staff,
        expected_checked_in: action === "consent" ? null : person.checked_in,
      }),
    });

    if (data.attendee) {
      const index = ciAttendees.findIndex((p) => p.id === person.id);
      if (index >= 0) ciAttendees[index] = data.attendee;
    }

    ciOnline = true;
    if (ok) {
      succeeded = true;
      if (action === "consent") {
        showToast(`Consent recorded for ${fullName(person)}`);
      } else {
        const undoAction = action === "checkin" ? "checkout" : "checkin";
        showToast(`${fullName(person)} checked ${action === "checkin" ? "in" : "out"}`, {
          undo: () => changeAttendee(data.attendee, undoAction),
        });
      }
    } else if (status === 409) {
      // Someone else got there first. The row has been refreshed above.
      ciHighlightId = person.id;
      succeeded = action === "consent"; // 409 on consent only means it's already recorded
      showToast(data.error, { isError: true });
    } else {
      showToast(data.error || "Something went wrong. Try again.", { isError: true });
    }
  } catch (err) {
    console.error(err);
    ciOnline = false;
    showToast("No connection. Nothing was changed. Try again when reconnected.", { isError: true });
  } finally {
    ciBusy.delete(person.id);
    render();
    if (ciHighlightId !== null) {
      setTimeout(() => {
        ciHighlightId = null;
      }, 1500);
    }
  }
  return succeeded;
}

// checks that run before a CHECK-IN only
function startCheckIn(person) {
  const needsConsent = person.needs_consent && !person.consent_signed;
  const badDob = person.issues.includes("future_dob") || person.issues.includes("invalid_dob");

  if (!needsConsent && !badDob && !person.duplicate_name) {
    changeAttendee(person, "checkin");
    return;
  }
  openCheckInDialog(person, needsConsent, badDob);
}

function openCheckInDialog(person, needsConsent, badDob) {
  const dialogEl = document.getElementById("ci-dialog");
  ciDialogId = person.id;

  const title = needsConsent
    ? "Consent form missing"
    : person.duplicate_name ? "Confirm the right person" : "Check details";
  const age = person.age !== null ? ` (age ${person.age})` : "";

  let html = `
    <h2>${title}</h2>
    <p><b>${escapeHtml(fullName(person))}</b> · DOB ${escapeHtml(person.date_of_birth || "unknown")}${age}</p>
  `;
  if (person.duplicate_name) {
    html += `<p>Another registered attendee has this exact name. Ask for their date of birth to confirm.</p>`;
  }
  if (badDob) {
    html += `<p>Date of birth looks wrong, so age can’t be verified. Consent is treated as required.</p>`;
  }
  if (needsConsent) {
    html += `<p>Parental consent form has <b>not</b> been completed.</p>`;
  }

  html += `<div class="ci-dialog-buttons">`;
  if (needsConsent) {
    html += `
      <button class="primary" data-choice="consent">Consent form received. Record it and check in</button>
      <button class="danger" data-choice="anyway">Check in anyway (will be flagged)</button>
    `;
  } else {
    html += `<button class="primary" data-choice="confirm">Yes, this is the right person. Check in</button>`;
  }
  html += `<button data-choice="cancel">Cancel</button></div>`;

  dialogEl.innerHTML = html;
  dialogEl.showModal();
}

async function showActivityLog() {
  const logEl = document.getElementById("ci-log");
  logEl.innerHTML = "<li>Loading…</li>";
  document.getElementById("ci-log-dialog").showModal();

  try {
    const { ok, data } = await apiRequest(CI_LOG_URL);
    if (!ok) throw new Error(`Log request failed: ${data.error}`);
    if (data.log.length === 0) {
      logEl.innerHTML = "<li>No activity yet.</li>";
      return;
    }
    logEl.innerHTML = data.log
      .map((entry) => {
        const time = new Date(entry.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        const verb = CI_LOG_VERBS[entry.action] || entry.action;
        const text = `${time} · ${entry.staff}: ${verb} ${entry.first_name} ${entry.last_name} (#${entry.attendee_id})`;
        return `<li>${escapeHtml(text)}</li>`;
      })
      .join("");
  } catch (err) {
    console.error(err);
    logEl.innerHTML = "<li>Could not load activity.</li>";
  }
}

//events
document.getElementById("ci-staff").addEventListener("input", (event) => {
  writeStaffName(event.target.value);
});

document.getElementById("ci-search").addEventListener("input", (event) => {
  ciQuery = event.target.value;
  render();
});

document.getElementById("ci-search").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && ciQuery) {
    // Enter with exactly one match = fast path
    const matches = ciAttendees.filter((p) => matchesQuery(p, ciQuery));
    if (matches.length === 1) {
      if (matches[0].checked_in) changeAttendee(matches[0], "checkout");
      else startCheckIn(matches[0]);
    }
  }
  if (event.key === "Escape") {
    event.target.value = "";
    ciQuery = "";
    render();
  }
});

document.getElementById("ci-list").addEventListener("click", (event) => {
  const btn = event.target.closest("button[data-action]");
  if (!btn) return;
  const person = findAttendee(Number(btn.dataset.id));
  if (!person) return;

  if (btn.dataset.action === "checkin") startCheckIn(person);
  if (btn.dataset.action === "checkout") changeAttendee(person, "checkout");
  if (btn.dataset.action === "consent") changeAttendee(person, "consent");
});

document.getElementById("ci-banners").addEventListener("click", (event) => {
  if (!event.target.closest("[data-action='show-issues']")) return;
  ciActiveTab = "issues";
  ciQuery = "";
  document.getElementById("ci-search").value = "";
  render();
});

document.getElementById("ci-toast").addEventListener("click", (event) => {
  if (!event.target.closest("[data-action='undo']")) return;
  document.getElementById("ci-toast").style.display = "none";
  if (ciUndo) ciUndo();
});

document.getElementById("ci-dialog").addEventListener("click", async (event) => {
  const btn = event.target.closest("[data-choice]");
  if (!btn) return;
  const dialogEl = document.getElementById("ci-dialog");
  const person = findAttendee(ciDialogId);
  dialogEl.close();
  if (!person || btn.dataset.choice === "cancel") return;

  if (btn.dataset.choice === "consent") {
    // Only check them in once the consent record has actually been saved
    const recorded = await changeAttendee(person, "consent");
    if (recorded) await changeAttendee(findAttendee(person.id), "checkin");
    return;
  }
  changeAttendee(person, "checkin");
});

document.getElementById("ci-log-button").addEventListener("click", showActivityLog);
document.getElementById("ci-log-close").addEventListener("click", () => {
  document.getElementById("ci-log-dialog").close();
});

//orchestration
async function loadAttendees() {
  if (ciBusy.size > 0) return; // don't overwrite a row while a request is in flight

  try {
    const { ok, data } = await apiRequest(CI_API_URL);
    if (!ok) throw new Error(`Attendee request failed: ${data.error}`);

    // only redraw when something changed, so a poll never steals focus from a button
    const snapshot = JSON.stringify(data.attendees);
    const changed = snapshot !== ciSnapshot || !ciOnline;
    ciAttendees = data.attendees;
    ciSnapshot = snapshot;
    ciOnline = true;
    if (changed) render();
  } catch (err) {
    console.error(err);
    if (ciOnline) {
      ciOnline = false;
      render();
    }
  }
}

document.getElementById("ci-staff").value = readStaffName();
loadAttendees();

setInterval(loadAttendees, CI_POLL_MS);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) loadAttendees();
});
