// app.js — UI wiring for the EU-FTL PWA.
import {
  computeFDP,
  minRest,
  CUMULATIVE_LIMITS,
  rollingSum,
  table2RowIndex,
  fmt,
  parseHHMM,
  tzOffsetMinutes,
  localToInstant,
  localClock,
  acclimatisationState,
  foldTzDiff,
} from "./ftl.js";
import {
  loadLog,
  addEntry,
  removeEntry,
  clearAll,
  loadFdpInputs,
  saveFdpInputs,
  loadTrip,
  saveTrip,
  addDuty,
  removeDuty,
  updateDuty,
  clearTrip,
  loadTrips,
  saveNamedTrip,
  loadNamedTrip,
  deleteNamedTrip,
} from "./store.js";
import { AIRPORTS } from "./airports.js";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ---------------------------------------------------------------------------
// Tab navigation
$$("nav.tabs button").forEach((btn) => {
  btn.addEventListener("click", () => {
    $$("nav.tabs button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    $$("section.view").forEach((v) => v.classList.remove("active"));
    $(`#view-${btn.dataset.view}`).classList.add("active");
    window.scrollTo({ top: 0 });
    if (btn.dataset.view === "cum") renderCumulative();
    if (btn.dataset.view === "trip") renderTrip();
  });
});

// Segmented controls: one active button per group
function segValue(groupId) {
  const on = $(`#${groupId} button.on`);
  return on ? on.dataset.v : null;
}
function setSegValue(groupId, v) {
  const btn = $(`#${groupId} button[data-v="${v}"]`);
  if (!btn) return;
  $$(`#${groupId} button`).forEach((b) => b.classList.remove("on"));
  btn.classList.add("on");
}
$$(".segmented").forEach((group) => {
  group.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn || btn.disabled) return;
    $$("button", group).forEach((b) => b.classList.remove("on"));
    btn.classList.add("on");
    if (group.id === "extension") toggleExtensionOptions(btn.dataset.v);
    if (group.id === "standby") $("#opt-standby").classList.toggle("hidden", btn.dataset.v !== "home");
    if (group.id === "rest-loc") calcRest();
    else if (group.id === "t-mode") {
      /* handled by its own listener in wireTrip */
    } else recalc();
  });
});

function toggleExtensionOptions(v) {
  $("#opt-inflight").classList.toggle("hidden", v !== "inflightRest");
  $("#opt-split").classList.toggle("hidden", v !== "split");
}

// Sectors stepper
$$(".step").forEach((b) =>
  b.addEventListener("click", () => {
    const input = $("#sectors");
    const next = Math.min(12, Math.max(1, (parseInt(input.value, 10) || 1) + Number(b.dataset.step)));
    input.value = next;
    recalc();
  })
);

// ---------------------------------------------------------------------------
// Prevent invalid combinations: the +1h extension is not allowed in Unknown state.
function enforceValidCombos() {
  const acclimatised = segValue("accl") === "1";
  const extBtn = $('#extension button[data-v="extended"]');
  extBtn.disabled = !acclimatised;
  extBtn.title = acclimatised ? "" : "Not permitted in an unknown state of acclimatisation";
  if (!acclimatised && extBtn.classList.contains("on")) {
    // fall back to Standard
    $$("#extension button").forEach((b) => b.classList.remove("on"));
    $('#extension button[data-v="none"]').classList.add("on");
    toggleExtensionOptions("none");
  }
}

// ---------------------------------------------------------------------------
// FDP live calculation
function readSectors() {
  return Math.max(1, Math.min(12, parseInt($("#sectors").value, 10) || 1));
}

function readFdpInputs() {
  return {
    reportMin: parseHHMM($("#report").value) ?? 0,
    acclimatised: segValue("accl") === "1",
    sectors: readSectors(),
    extension: segValue("extension"),
    restClass: parseInt($("#restClass").value, 10),
    additionalCrew: parseInt($("#addCrew").value, 10),
    longSector9h: $("#long9h").checked,
    breakMin: parseInt($("#breakMin").value, 10) || 0,
    splitPrePostMin: parseInt($("#splitPpf").value, 10) || 30,
    breakStartMin: parseHHMM($("#breakStart").value), // leeg = null; echte 00:00 = 0
    suitableAccommodation: $("#suitableAcc").checked,
    standby: segValue("standby"),
    standbyDurMin: parseInt($("#standbyDur").value, 10) || 0,
    plannedFdpMin: parseHHMM($("#planned").value) || null,
    commandersDiscretion: $("#cd").checked,
  };
}

// ---------------------------------------------------------------------------
// Route & time zones -> state of acclimatisation (EASA Table 1)
const isoLocal = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const todayISO = () => isoLocal(new Date());

function resolveAirport(raw) {
  const c = (raw || "").trim().toUpperCase();
  if (c.length !== 3) return null;
  const a = AIRPORTS[c];
  return a ? { code: c, ...a } : { code: c, missing: true };
}

function utcOffsetLabel(min) {
  const s = min >= 0 ? "+" : "−";
  const a = Math.abs(min);
  return `UTC${s}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

// Signed hour difference as ±H:MM.
function signedHM(h) {
  const s = h >= 0 ? "+" : "−";
  const a = Math.abs(h);
  const hh = Math.floor(a + 1e-9);
  const mm = Math.round((a - hh) * 60);
  return `${s}${hh}:${String(mm).padStart(2, "0")}`;
}

// Build the derived route/acclimatisation picture from the current inputs.
function computeRoute() {
  const home = resolveAirport($("#homebase").value);
  const dep = resolveAirport($("#dep").value);
  const arr = resolveAirport($("#arr").value);
  const active = home && !home.missing && dep && !dep.missing;
  if (!active) return { active: false, home, dep, arr };

  const mode = segValue("report-mode") || "LT";
  const rMin = parseHHMM($("#report").value) ?? 0;
  const rDate = $("#report-date").value || todayISO();
  const [ry, rmo, rd] = rDate.split("-").map(Number);
  const rh = Math.floor(rMin / 60);
  const rm = rMin % 60;

  const reportInstant =
    mode === "UTC"
      ? new Date(Date.UTC(ry, rmo - 1, rd, rh, rm))
      : localToInstant(dep.z, ry, rmo, rd, rh, rm);

  const homeClock = localClock(home.z, reportInstant);
  const depClock = localClock(dep.z, reportInstant);
  if (!homeClock || !depClock) return { active: false, home, dep, arr };

  const timeDiffHours = (depClock.offsetMin - homeClock.offsetMin) / 60;

  // Elapsed since reporting at home base (acclimatised) at the trip start.
  let elapsedMin = 0;
  const tsDate = $("#trip-start-date").value;
  const tsMin = parseHHMM($("#trip-start-time").value);
  if (tsDate && tsMin != null) {
    const [ty, tmo, td] = tsDate.split("-").map(Number);
    const refInstant = localToInstant(home.z, ty, tmo, td, Math.floor(tsMin / 60), tsMin % 60);
    elapsedMin = Math.max(0, Math.round((reportInstant - refInstant) / 60000));
  }

  const state = acclimatisationState({ timeDiffHours, elapsedMin });
  const acclimatised = state.code !== "X";
  // GM1 ORO.FTL.105(2): when the reporting point lies within the 2 h band around
  // the acclimatised (home) time, the reference time is the LOCAL time at the
  // reporting point — Table 1 is only consulted for a difference > 2 h. So the
  // home-base reference time applies only to a state-B duty more than 2 h away.
  const withinBand = Math.abs(foldTzDiff(timeDiffHours)) <= 2;
  const refIsHome = state.code === "B" && !withinBand;
  const reportMinForTable = refIsHome ? homeClock.min : depClock.min;

  let arrClock = null,
    flightDiffHours = null,
    homeArrDiffHours = null;
  if (arr && !arr.missing) {
    arrClock = localClock(arr.z, reportInstant);
    if (arrClock) {
      flightDiffHours = (arrClock.offsetMin - depClock.offsetMin) / 60;
      homeArrDiffHours = (arrClock.offsetMin - homeClock.offsetMin) / 60;
    }
  }

  return {
    active: true,
    home,
    dep,
    arr,
    mode,
    reportInstant,
    homeClock,
    depClock,
    arrClock,
    timeDiffHours,
    elapsedMin,
    state,
    acclimatised,
    withinBand,
    refIsHome,
    reportMinForTable,
    flightDiffHours,
    homeArrDiffHours,
  };
}

function showApInfo(id, ap, inst) {
  const el = $(`#${id}-info`);
  if (!ap) {
    el.textContent = "";
    el.className = "hint ap-info";
    return;
  }
  if (ap.missing) {
    el.textContent = `Unknown IATA code “${ap.code}”.`;
    el.className = "hint ap-info bad";
    return;
  }
  const off = tzOffsetMinutes(ap.z, inst);
  const offLabel = off == null ? ap.z : utcOffsetLabel(off);
  el.textContent = `${ap.code} — ${ap.c}, ${ap.y} (${offLabel})`;
  el.className = "hint ap-info ok";
}

function line(k, v) {
  return `<div class="route-line"><span class="rk">${k}</span><span class="rv">${v}</span></div>`;
}

function renderRouteSummary(route) {
  const rows = [];
  const st = route.state.code;
  const refHome = route.refIsHome; // reference time = home (only state B beyond 2 h)
  rows.push(line(`Time difference (${route.dep.code} vs home ${route.home.code})`, signedHM(route.timeDiffHours)));
  rows.push(line("Elapsed since home-base report", fmt(route.elapsedMin)));
  if (refHome) {
    const left = 48 * 60 - route.elapsedMin;
    rows.push(line("48 h home-acclimatised window", left > 0 ? `${fmt(left)} left` : "elapsed"));
  }
  if (route.arrClock) {
    rows.push(line(`Time change this flight (${route.dep.code}→${route.arr.code})`, signedHM(route.flightDiffHours)));
    rows.push(line(`Destination vs home (${route.arr.code} vs ${route.home.code})`, signedHM(route.homeArrDiffHours)));
  }
  const cls = st === "X" ? "unknown" : "accl";
  const refCode = refHome ? route.home.code : route.dep.code;
  let title;
  if (st === "X") title = "State X — unknown acclimatisation";
  else if (route.withinBand)
    title = `Acclimatised — reference ${route.dep.code} (local, within 2 h of ${route.home.code})`;
  else title = `State ${st} — acclimatised to ${refHome ? route.home.code + " (home)" : route.dep.code + " (local)"}`;
  const used =
    st === "X"
      ? "Table 3 (unknown state) applies"
      : `Table 2 at ${fmt(route.reportMinForTable)} ${refCode} local`;
  let why = "";
  if (route.withinBand)
    why = `<small>${route.dep.code} is within the 2 h band around your reference (${route.home.code}) time → still acclimatised; the reference time is the local reporting time. GM1 ORO.FTL.105(2).</small>`;
  else if (st === "B")
    why = `<small>More than 2 h from home but within the first 48 h after your home-base report → still acclimatised to your reference (home) time.</small>`;
  else if (st === "D")
    why = `<small>More than 48 h elapsed and re-acclimatised to the local zone.</small>`;
  rows.push(`<div class="route-state ${cls}">${title}<small>${used}</small>${why}</div>`);
  $("#route-summary").innerHTML = rows.join("");
}

// Reflect the derived route state in the FDP controls (or restore manual mode).
function applyRouteUI(route) {
  const inst = route.active ? route.reportInstant : new Date();
  showApInfo("homebase", route.home, inst);
  showApInfo("dep", route.dep, inst);
  showApInfo("arr", route.arr, inst);

  const acclBtns = $$("#accl button");
  if (route.active) {
    $("#report-mode").classList.remove("hidden");
    $("#report-date-wrap").classList.remove("hidden");
    $("#opt-route").classList.remove("hidden");
    $("#report-sub").textContent =
      route.mode === "UTC"
        ? "— entered as UTC (Z); converted via the departure zone"
        : "— local time at the departure airport";

    $("#accl").classList.add("derived");
    acclBtns.forEach((b) => {
      b.disabled = true;
      b.classList.toggle("on", (b.dataset.v === "1") === route.acclimatised);
    });
    $("#accl-auto").classList.remove("hidden");
    $("#accl-hint").textContent =
      route.state.code === "X"
        ? "Computed from your route (Table 1): unknown state → Table 3."
        : route.withinBand
          ? `Computed from your route: ${route.dep.code} is within the 2 h band around ${route.home.code} → acclimatised, reference = local time, Table 2 at ${fmt(route.reportMinForTable)} ${route.dep.code} local. GM1 ORO.FTL.105(2).`
          : route.refIsHome
            ? `Computed from your route (Table 1): within 48 h of your home-base report → still acclimatised to ${route.home.code} (reference), Table 2 at ${fmt(route.reportMinForTable)} ${route.home.code} local.`
            : `Computed from your route (Table 1): re-acclimatised to ${route.dep.code} (local), Table 2 at ${fmt(route.reportMinForTable)} ${route.dep.code} local.`;
    renderRouteSummary(route);
  } else {
    $("#report-mode").classList.add("hidden");
    $("#report-date-wrap").classList.add("hidden");
    $("#opt-route").classList.add("hidden");
    $("#report-sub").textContent = "— local time at your acclimatised reference point";
    $("#accl").classList.remove("derived");
    acclBtns.forEach((b) => (b.disabled = false));
    $("#accl-auto").classList.add("hidden");
    $("#accl-hint").textContent = '"Unknown" applies the reduced Table 3 after crossing several time zones.';
    $("#route-summary").innerHTML = "";
  }
}

function recalc() {
  const route = computeRoute();
  applyRouteUI(route);
  highlightTable1(route);
  enforceValidCombos();
  const inp = readFdpInputs();
  if (route.active) {
    inp.reportMin = route.reportMinForTable;
    inp.acclimatised = route.acclimatised;
  }
  const res = computeFDP(inp);

  $("#r-max").textContent = fmt(res.maxFDPMinutes);
  $("#r-off").textContent = fmt(res.latestOffBlocks);

  // Commander's-discretion line
  const cdEl = $("#r-cd");
  if (res.cdMaxMinutes != null) {
    cdEl.className = "cd-line";
    cdEl.innerHTML = `With commander's discretion: <strong>${fmt(res.cdMaxMinutes)}</strong> <span class="cd-plus">(+${fmt(res.cdCapMinutes)} max)</span>`;
  } else {
    cdEl.className = "cd-line hidden";
    cdEl.innerHTML = "";
  }

  // Verdict badge (three states)
  const vEl = $("#r-verdict");
  const v = res.verdict;
  if (v && v.state === "ok") {
    vEl.className = "verdict ok";
    vEl.innerHTML = `<span class="vlabel">✓ Within limits</span><span class="vsub">Planned ${fmt(v.plannedFdpMin)} · ${fmt(v.margin)} margin</span>`;
  } else if (v && v.state === "cd") {
    vEl.className = "verdict cd";
    vEl.innerHTML = `<span class="vlabel">⚠ Requires commander's discretion</span><span class="vsub">Planned ${fmt(v.plannedFdpMin)} · ${fmt(v.overNormal)} over the normal max (within +${fmt(v.cdCapMinutes)} CD)</span>`;
  } else if (v && v.state === "bad") {
    vEl.className = "verdict bad";
    vEl.innerHTML = `<span class="vlabel">✕ Exceeds limit</span><span class="vsub">Planned ${fmt(v.plannedFdpMin)} · over by ${fmt(v.over)}${v.usedCd ? " even with discretion" : ""}</span>`;
  } else {
    vEl.className = "verdict hidden";
    vEl.innerHTML = "";
  }

  $("#r-breakdown").innerHTML = res.steps
    .map(
      (s) =>
        `<li class="${s.delta ? "delta" : ""}"><span>${s.label}</span><span class="v">${
          s.delta && s.minutes > 0 ? "+" : ""
        }${fmt(s.minutes)}</span></li>`
    )
    .join("");

  const alerts = [];
  if (res.woclEncroachmentMinutes > 0)
    alerts.push(`<div class="alert info">WOCL encroachment: ${fmt(res.woclEncroachmentMinutes)}</div>`);
  res.warnings.forEach((w) => alerts.push(`<div class="alert warn">⚠️ ${w}</div>`));
  $("#r-alerts").innerHTML = alerts.join("");

  highlightReference(inp);
  saveFdpInputs(collectPersist());
}

// Live listeners on every input in the FDP view
$$("#view-fdp input, #view-fdp select").forEach((el) => el.addEventListener("input", recalc));

// ---------------------------------------------------------------------------
// Cumulative limits
function tone(pct) {
  if (pct >= 100) return "danger";
  if (pct >= 85) return "warn";
  return "";
}

function renderCumulative() {
  const ref = $("#cum-ref").value || new Date().toISOString().slice(0, 10);
  const entries = loadLog();
  const blocks = [];

  const bar = (label, usedMin, limitMin) => {
    const pct = limitMin ? (usedMin / limitMin) * 100 : 0;
    return `<div class="limit">
      <div class="top"><span class="name">${label}</span>
        <span class="val">${fmt(usedMin)} / ${fmt(limitMin)} (${Math.round(pct)}%)</span></div>
      <div class="bar"><span class="${tone(pct)}" style="width:${Math.min(100, pct)}%"></span></div>
    </div>`;
  };

  blocks.push("<h3>Duty</h3>");
  CUMULATIVE_LIMITS.duty.forEach((l) => blocks.push(bar(l.label, rollingSum(entries, "dutyMin", l.days, ref), l.limitMin)));
  blocks.push("<h3>Block hours (flight time)</h3>");
  CUMULATIVE_LIMITS.flight.forEach((l) => blocks.push(bar(l.label, rollingSum(entries, "flightMin", l.days, ref), l.limitMin)));

  $("#cum-limits").innerHTML = blocks.join("");
  renderLog(entries);
}

function renderLog(entries) {
  const list = $("#log-list");
  if (!entries.length) {
    list.innerHTML = '<div class="empty">No duty logged yet.</div>';
    return;
  }
  list.innerHTML = entries
    .map(
      (e) => `<div class="log-entry">
        <span class="d">${e.date}</span>
        <span class="meta">duty ${fmt(e.dutyMin)} · block ${fmt(e.flightMin)}</span>
        <button class="del" data-id="${e.id}" aria-label="delete">×</button>
      </div>`
    )
    .join("");
  $$(".del", list).forEach((btn) =>
    btn.addEventListener("click", () => {
      removeEntry(btn.dataset.id);
      renderCumulative();
    })
  );
}

$("#cum-ref").addEventListener("input", renderCumulative);

$("#log-add").addEventListener("click", () => {
  const date = $("#log-date").value;
  if (!date) {
    $("#log-date").focus();
    return;
  }
  addEntry({ date, dutyMin: parseHHMM($("#log-duty").value) || 0, flightMin: parseHHMM($("#log-flight").value) || 0 });
  renderCumulative();
});

$("#log-clear").addEventListener("click", () => {
  if (confirm("Clear all logged duty?")) {
    clearAll();
    renderCumulative();
  }
});

// ---------------------------------------------------------------------------
// Rest (live)
function calcRest() {
  const res = minRest({
    prevDutyMin: parseHHMM($("#rest-duty").value) || 0,
    homeBase: segValue("rest-loc") === "1",
    commandersDiscretion: $("#rest-cd").checked,
  });
  $("#rest-r").textContent = fmt(res.minutes);
  $("#rest-note").textContent = res.note;

  const cdEl = $("#rest-cd-line");
  if (res.cdMinutes != null) {
    cdEl.className = "cd-line";
    const reduced = res.minutes - res.cdMinutes;
    cdEl.innerHTML =
      reduced > 0
        ? `With commander's discretion: <strong>${fmt(res.cdMinutes)}</strong> <span class="cd-plus">(−${fmt(reduced)}, floor 10:00)</span>`
        : `With commander's discretion: <strong>${fmt(res.cdMinutes)}</strong> <span class="cd-plus">(already at the 10:00 floor)</span>`;
  } else {
    cdEl.className = "cd-line hidden";
    cdEl.innerHTML = "";
  }
}
$("#rest-duty").addEventListener("input", calcRest);
$("#rest-cd").addEventListener("input", calcRest);

// ---------------------------------------------------------------------------
// Reference tables
const T2_ROWS = [
  ["05:00-05:14", [720, 690, 660, 630, 600, 570, 540, 540, 540]],
  ["05:15-05:29", [735, 705, 675, 645, 615, 585, 555, 540, 540]],
  ["05:30-05:44", [750, 720, 690, 660, 630, 600, 570, 540, 540]],
  ["05:45-05:59", [765, 735, 705, 675, 645, 615, 585, 555, 540]],
  ["06:00-13:29", [780, 750, 720, 690, 660, 630, 600, 570, 540]],
  ["13:30-13:59", [765, 735, 705, 675, 645, 615, 585, 555, 540]],
  ["14:00-14:29", [750, 720, 690, 660, 630, 600, 570, 540, 540]],
  ["14:30-14:59", [735, 705, 675, 645, 615, 585, 555, 540, 540]],
  ["15:00-15:29", [720, 690, 660, 630, 600, 570, 540, 540, 540]],
  ["15:30-15:59", [705, 675, 645, 615, 585, 555, 540, 540, 540]],
  ["16:00-16:29", [690, 660, 630, 600, 570, 540, 540, 540, 540]],
  ["16:30-16:59", [675, 645, 615, 585, 555, 540, 540, 540, 540]],
  ["17:00-04:59", [660, 630, 600, 570, 540, 540, 540, 540, 540]], // night = row index -1
];
const COLS = ["1-2", "3", "4", "5", "6", "7", "8", "9", "10+"];

function colIndex(sectors) {
  if (sectors <= 2) return 0;
  if (sectors >= 10) return 8;
  return sectors - 2;
}

const T1_ROWS = [
  ["< 4", ["B", "D", "D", "D", "D"]],
  ["≤ 6", ["B", "X", "D", "D", "D"]],
  ["≤ 9", ["B", "X", "X", "D", "D"]],
  ["≤ 12", ["B", "X", "X", "X", "D"]],
];
const T1_COLS = ["< 48", "48–71:59", "72–95:59", "96–119:59", "≥ 120"];

function buildRefTables() {
  $("#tbl1").innerHTML =
    `<tr><th>Δtz&nbsp;\\&nbsp;elapsed</th>${T1_COLS.map((c) => `<th>${c}</th>`).join("")}</tr>` +
    T1_ROWS.map(
      ([r, vals], i) =>
        `<tr><td class="rowhead">${r}</td>${vals
          .map((v, c) => `<td data-t1="${i}-${c}">${v}</td>`)
          .join("")}</tr>`
    ).join("");

  const head = `<tr><th>Start of FDP<br><small class="th-sub">reference time</small></th>${COLS.map((c) => `<th>${c}</th>`).join("")}</tr>`;
  $("#tbl2").innerHTML =
    head +
    T2_ROWS.map(
      ([r, vals], i) =>
        `<tr data-row="${i}"><td class="rowhead">${r}</td>${vals.map((v, c) => `<td data-col="${c}">${fmt(v)}</td>`).join("")}</tr>`
    ).join("");

  $("#tbl3").innerHTML =
    `<tr>${COLS.slice(0, 7).map((c) => `<th>${c}</th>`).join("")}</tr>` +
    `<tr>${[660, 630, 600, 570, 540, 540, 540].map((v, c) => `<td data-col3="${c}">${fmt(v)}</td>`).join("")}</tr>`;

  const ifrCell = (crew, cls, v) => `<td data-ifr="${crew}-${cls}">${fmt(v)}</td>`;
  $("#tblIfr").innerHTML =
    `<tr><th>Additional crew</th><th>Class 1</th><th>Class 2</th><th>Class 3</th></tr>` +
    `<tr><td class="rowhead">1 extra</td>${ifrCell(1, 1, 960)}${ifrCell(1, 2, 900)}${ifrCell(1, 3, 840)}</tr>` +
    `<tr><td class="rowhead">2 extra</td>${ifrCell(2, 1, 1020)}${ifrCell(2, 2, 960)}${ifrCell(2, 3, 900)}</tr>`;
}

// Highlight the applicable cell in the reference tables for the current inputs.
function highlightReference(inp) {
  $$("#tbl2 td.hl, #tbl3 td.hl, #tblIfr td.hl").forEach((td) => td.classList.remove("hl"));
  const col = colIndex(inp.sectors);
  const ctx = $("#ref-context");
  const ctxIfr = $("#ref-context-ifr");
  ctxIfr.textContent = "";

  // In-flight rest mode uses its own table, not Table 2/3.
  if (inp.extension === "inflightRest") {
    const cell = $(`#tblIfr td[data-ifr="${inp.additionalCrew}-${inp.restClass}"]`);
    if (cell) cell.classList.add("hl");
    const plus = inp.longSector9h && inp.sectors <= 2 ? " · +1h long-haul augmentation" : "";
    ctxIfr.textContent = `Highlighted: class ${inp.restClass}, ${inp.additionalCrew} additional crew${plus}.`;
    ctx.textContent = "Not used in in-flight rest mode — see the in-flight rest table below.";
    return;
  }

  if (inp.acclimatised) {
    const idx = table2RowIndex(inp.reportMin);
    const rowI = idx >= 0 ? idx : 12; // 12 = night row
    const cell = $(`#tbl2 tr[data-row="${rowI}"] td[data-col="${col}"]`);
    if (cell) cell.classList.add("hl");
    ctx.textContent = `Highlighted: report ${fmt(inp.reportMin)}, ${inp.sectors} sector${inp.sectors > 1 ? "s" : ""}.`;
  } else {
    const c3 = $(`#tbl3 td[data-col3="${Math.min(col, 6)}"]`);
    if (c3) c3.classList.add("hl");
    ctx.textContent = `Unknown state — see Table 3 (${inp.sectors} sector${inp.sectors > 1 ? "s" : ""}).`;
  }
}

// Highlight the applicable Table 1 cell for the current route (if any).
function highlightTable1(route) {
  $$("#tbl1 td.hl").forEach((td) => td.classList.remove("hl"));
  const ctx = $("#ref-context-t1");
  if (!route || !route.active) {
    ctx.textContent = "Fill in a home base and departure airport on the FDP tab to resolve a cell.";
    return;
  }
  const { row, col, code } = route.state;
  const cell = $(`#tbl1 td[data-t1="${row}-${col}"]`);
  if (cell) cell.classList.add("hl");
  ctx.textContent = `Highlighted: ${route.dep.code} is ${signedHM(route.timeDiffHours)} vs ${route.home.code}, ${fmt(route.elapsedMin)} since home report → ${code}.`;
}

// ---------------------------------------------------------------------------
// Trip — a sequence of duties with the required rest shown between them.
function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso + "T00:00:00");
  if (isNaN(d)) return iso;
  return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

// Per-duty computed context, so an expanded duty can render its own tables.
let tripCtx = {};
let editingId = null; // id of the duty currently being edited (else null)
let composing = false; // true while a new (not-yet-saved) duty form is open
let reportTouched = false; // true once the Report time was set by hand this form (don't auto-overwrite)
let long9hOverrideOff = false; // true once the user turned the auto +1h off for this form
let offBlockTouched = false; // true once the first off-block was set by hand (don't auto-fill from Report)
let plannedTouched = false; // true once Planned FDP was set by hand (don't auto-fill from on-blocks)

// Derived FDP from the entered block schedule: sign-on → last on-blocks, in
// minutes. Mirrors the schedule computation in computeDuty.
function scheduleFdpFromLegs(signOnMin, legs) {
  if (signOnMin == null || !legs.length) return null;
  let floor = signOnMin;
  const depAbs = [];
  legs.forEach((l, i) => {
    if (l.dep == null) { depAbs[i] = null; return; }
    let a = l.dep;
    while (a < floor) a += 1440;
    depAbs[i] = a;
    floor = a + legBlock(l);
  });
  const lastLeg = legs[legs.length - 1];
  const lastDepAbs = depAbs[depAbs.length - 1];
  return lastLeg && lastDepAbs != null && legBlock(lastLeg) > 0 ? lastDepAbs + legBlock(lastLeg) - signOnMin : null;
}
// Pre-flight / sign-on default (minutes) by the duty's From vs home base.
function currentPreMin() {
  const dep = $("#t-dep").value.trim().toUpperCase();
  const home = $("#t-home").value.trim().toUpperCase();
  const preHome = Math.max(0, parseInt($("#t-preflight-home").value, 10) || 0);
  const preOut = Math.max(0, parseInt($("#t-preflight-out").value, 10) || 0);
  return dep && home && dep === home ? preHome : preOut;
}
// Report/sign-on → first off-block = Report + pre-flight, unless hand-set.
function syncOffBlock() {
  if (offBlockTouched) return;
  const el = document.querySelector('#t-legs .leg-f[data-i="0"][data-f="dep"]');
  if (!el) return;
  const report = parseHHMM($("#t-time").value);
  if (report == null) return;
  el.value = fmt((((report + currentPreMin()) % 1440) + 1440) % 1440);
  setAutoFilled(el, true);
}
// Off/on-blocks → Planned FDP (= sign-on → last on-blocks), unless hand-set.
function syncPlannedFromBlocks() {
  if (plannedTouched) return;
  const fdp = scheduleFdpFromLegs(parseHHMM($("#t-time").value), readLegs());
  $("#t-planned").value = fdp != null ? fmt(fdp) : "";
  setAutoFilled($("#t-planned"), fdp != null);
}

// Mark a field the app filled in itself: red value + a small "auto" tag right
// after the time. Cleared when the user types in the field.
function setAutoFilled(el, on) {
  if (!el) return;
  el.classList.toggle("auto-filled", on);
  // Wrap the input once in a positioned span so the tag can sit beside the time.
  let wrap = el.parentElement;
  if (!wrap || !wrap.classList.contains("auto-wrap")) {
    wrap = document.createElement("span");
    wrap.className = "auto-wrap";
    el.parentNode.insertBefore(wrap, el);
    wrap.appendChild(el);
  }
  let tag = wrap.querySelector(".auto-tag");
  if (on && !tag) {
    tag = document.createElement("sup");
    tag.className = "auto-tag";
    tag.textContent = "auto";
    wrap.appendChild(tag);
  } else if (!on && tag) {
    tag.remove();
  }
}

// Is the +1h long-haul augmentation (CS FTL.1.205(c)(4)) applicable, from the
// current form: in-flight rest, at most 2 sectors, one sector > 9h flight time.
function currentLong9hEligible() {
  if ($("#t-ext").value !== "inflightRest") return false;
  if (readSectorsTrip() > 2) return false;
  // Flight time = block time (off-block → on-block) per sector.
  return readLegs().some((l) => legBlock(l) > 540);
}
// Auto-select the +1h checkbox when applicable (in-flight rest, ≤ 2 sectors, a
// sector > 9h), unless the user turned it off; untick it again when no longer
// applicable (sector < 9h, not augmented, or > 2 sectors).
function syncLong9hAuto() {
  const cb = $("#t-long9h");
  if (!cb) return;
  if (currentLong9hEligible()) {
    if (!long9hOverrideOff) cb.checked = true;
  } else {
    cb.checked = false;
    long9hOverrideOff = false; // reset so it can auto-select again next time
  }
}

// Load a stored duty back into the "add duty" form for editing.
function fillDutyForm(duty) {
  $("#t-date").value = duty.date || todayISO();
  $("#t-time").value = fmt(duty.time);
  reportTouched = true; // editing an existing duty: its Report is meaningful, don't auto-overwrite
  long9hOverrideOff = false; // allow the +1h to auto-select for this duty
  $("#t-dep").value = duty.dep || "";
  $("#t-arr").value = duty.arr || "";
  // Auto vs hand-set: an off-block / Planned FDP that still equals what the app
  // would derive counts as auto, so later edits to Report or on-blocks keep
  // updating it live; a value that differs is treated as hand-set and left alone.
  const legs0 = dutyLegs(duty);
  const savedDep = legs0[0] && legs0[0].dep != null ? legs0[0].dep : null;
  // Prefer the stored auto flags; fall back to equality for duties saved before
  // those flags existed (an off-block / FDP still equal to the derived value
  // counts as auto, so later edits keep updating it live).
  if (duty.offAuto !== undefined) {
    offBlockTouched = savedDep != null && !duty.offAuto;
  } else {
    const expectOff = duty.time != null ? (((duty.time + currentPreMin()) % 1440) + 1440) % 1440 : null;
    offBlockTouched = savedDep != null && savedDep !== expectOff;
  }
  if (duty.plannedAuto !== undefined) {
    plannedTouched = duty.planned != null && !duty.plannedAuto;
  } else {
    const expectPlanned = scheduleFdpFromLegs(duty.time, legs0);
    plannedTouched = duty.planned != null && duty.planned !== expectPlanned;
  }
  $("#t-sectors").value = duty.sectors || 1;
  $("#t-ext").value = duty.ext || "none";
  $("#t-restClass").value = duty.restClass || 1;
  $("#t-addCrew").value = duty.addCrew || 1;
  $("#t-long9h").checked = !!duty.long9h;
  $("#t-breakMin").value = duty.breakMin || 180;
  $("#t-splitPpf").value = duty.splitPpf || 30;
  $("#t-breakStart").value = duty.breakStart != null ? fmt(duty.breakStart) : "";
  $("#t-suitableAcc").checked = duty.suitableAcc !== false;
  $("#t-planned").value = duty.planned != null ? fmt(duty.planned) : "";
  $("#t-cd").checked = !!duty.cd;
  $("#t-cdCap").value = duty.cdCap != null ? fmt(duty.cdCap) : "";
  setAutoFilled($("#t-time"), false); // clear any stale auto markers before re-sync
  setAutoFilled($("#t-planned"), false);
  renderLegsForm(duty.sectors || 1, dutyLegs(duty));
  toggleTripOptions();
  syncRestHome();
  syncSignOn();
  // An auto off-block: show it red again, keeping its stored value — only a later
  // Report edit re-derives it, so re-opening never silently shifts the time.
  const off0 = document.querySelector('#t-legs .leg-f[data-i="0"][data-f="dep"]');
  if (off0 && !offBlockTouched && savedDep != null) setAutoFilled(off0, true);
  syncPlannedFromBlocks(); // show the derived FDP in the field for an on-block duty
}

// Keep the form card's heading in sync: "Duty N", where N is the duty being
// edited, or the next one to compose.
function setFormTitle() {
  const el = $("#t-form-title");
  if (!el) return;
  const trip = loadTrip();
  let n = trip.duties.length + 1;
  if (editingId) {
    const idx = trip.duties.findIndex((d) => d.id === editingId);
    if (idx >= 0) n = idx + 1;
  }
  el.textContent = `Duty ${n}`;
}

function enterEditMode(id, scroll = true) {
  const trip = loadTrip();
  if (!trip.duties.some((d) => d.id === id)) return;
  editingId = id;
  composing = false;
  $("#t-add").textContent = "Save changes";
  $("#t-cancel").textContent = "Cancel edit";
  $("#t-cancel").classList.remove("hidden");
  renderTrip(); // moves the form into this duty's slot, collapses its summary
  fillDutyForm(tripCtx[id].duty);
  renderTripPreview();
  if (scroll) $("#t-form-card").scrollIntoView({ behavior: "smooth", block: "start" });
}

// Open a fresh form for a brand-new duty at the end of the stack.
function startComposing(scroll = true) {
  editingId = null;
  composing = true;
  $("#t-add").textContent = "Save duty";
  $("#t-cancel").textContent = "Cancel";
  $("#t-cancel").classList.remove("hidden");
  startNextDutyForm(); // fill defaults + title
  renderTrip();
  renderTripPreview();
  if (scroll) $("#t-form-card").scrollIntoView({ behavior: "smooth", block: "start" });
}

// Close the editor: fold the duty back into a collapsed block (nothing open).
function exitEditMode() {
  editingId = null;
  composing = false;
  $("#t-cancel").classList.add("hidden");
  renderTrip(); // hides the form, shows the "+ Add new duty" button
}

// Earliest legal reporting for the next duty = the previous duty's sign-off
// (endInstant) + its required minimum rest (ORO.FTL.235). Returns the report time
// as minutes-past-midnight plus the date it falls on, in the next duty's report
// clock: UTC when the trip is in UTC mode (or the new From is unknown), otherwise
// local time at the new From (= the previous duty's arrival). null for the first duty.
function earliestNextReport(trip, last) {
  if (!last || !trip.duties.length) return null;
  const homeAp = resolveAirport(trip.home);
  const refInstant = computeDuty(homeAp, trip.mode, trip.duties[0], null, trip.postMin, trip.preHomeMin, trip.preOutMin)
    .reportInstant;
  const c = computeDuty(homeAp, trip.mode, last, refInstant, trip.postMin, trip.preHomeMin, trip.preOutMin);
  if (!c || !c.endInstant) return null;
  const req = minRest({ prevDutyMin: c.dutyPeriodMin, homeBase: last.restHome }).minutes;
  const inst = new Date(c.endInstant.getTime() + req * 60000);
  const newDep = resolveAirport(last.arr);
  const useUTC = trip.mode === "UTC" || !newDep || newDep.missing;
  const off = useUTC ? 0 : tzOffsetMinutes(newDep.z, inst) || 0;
  const ld = new Date(inst.getTime() + off * 60000); // wall-clock as a shifted UTC date
  const p2 = (n) => String(n).padStart(2, "0");
  return {
    reportMin: ld.getUTCHours() * 60 + ld.getUTCMinutes(),
    dateISO: `${ld.getUTCFullYear()}-${p2(ld.getUTCMonth() + 1)}-${p2(ld.getUTCDate())}`,
  };
}

// Clear the form to defaults for the next duty: carry the previous arrival
// forward as the next departure and advance the date by one day.
function startNextDutyForm() {
  const trip = loadTrip();
  const last = trip.duties[trip.duties.length - 1];
  // Earliest legal next reporting = previous sign-off + required minimum rest.
  // Expressed in the new duty's report clock (UTC, or local at the new From).
  const nextStart = earliestNextReport(trip, last);
  $("#t-dep").value = last && last.arr ? last.arr : "";
  $("#t-arr").value = "";
  $("#t-sectors").value = 1;
  $("#t-ext").value = "none";
  $("#t-restClass").value = 1;
  $("#t-addCrew").value = 1;
  $("#t-long9h").checked = false;
  $("#t-breakMin").value = 180;
  $("#t-splitPpf").value = 30;
  $("#t-breakStart").value = "";
  $("#t-suitableAcc").checked = true;
  $("#t-planned").value = "";
  $("#t-cd").checked = false;
  $("#t-cdCap").value = "";
  $("#t-time").value = nextStart ? fmt(nextStart.reportMin) : "06:00";
  reportTouched = false; // fresh duty: allow the off-block to pre-fill the Report
  long9hOverrideOff = false; // allow the +1h to auto-select for this duty
  offBlockTouched = false; // fresh duty: allow Report → off-block auto-fill
  plannedTouched = false; // fresh duty: allow on-blocks → Planned FDP auto-fill
  // Date: the day the earliest next reporting falls on; else the day after the
  // last duty; else today for the very first duty.
  if (nextStart) {
    $("#t-date").value = nextStart.dateISO;
  } else if (last && last.date) {
    const dnext = new Date(last.date + "T00:00:00");
    dnext.setDate(dnext.getDate() + 1);
    $("#t-date").value = isoLocal(dnext);
  } else {
    $("#t-date").value = todayISO();
  }
  renderLegsForm(1, []);
  setAutoFilled($("#t-time"), false); // clear any stale auto markers
  setAutoFilled($("#t-planned"), false);
  toggleTripOptions();
  syncRestHome();
  setFormTitle();
}

// --- compact reference-table builders with one highlighted cell ---------
function dtTable1(state) {
  const head = `<tr><th>Δtz \\ elapsed</th>${T1_COLS.map((c) => `<th>${c}</th>`).join("")}</tr>`;
  const body = T1_ROWS.map(
    ([r, vals], i) =>
      `<tr><td class="rowhead">${r}</td>${vals
        .map((v, ci) => `<td class="${state && state.row === i && state.col === ci ? "hl" : ""}">${v}</td>`)
        .join("")}</tr>`
  ).join("");
  return `<table class="ref">${head}${body}</table>`;
}
function dtTable2(hlRow, col) {
  const head = `<tr><th>Start of FDP</th>${COLS.map((c) => `<th>${c}</th>`).join("")}</tr>`;
  const body = T2_ROWS.map(
    ([r, vals], i) =>
      `<tr><td class="rowhead">${r}</td>${vals
        .map((v, ci) => `<td class="${i === hlRow && ci === col ? "hl" : ""}">${fmt(v)}</td>`)
        .join("")}</tr>`
  ).join("");
  return `<table class="ref">${head}${body}</table>`;
}
function dtTable3(col) {
  const c3 = Math.min(col, 6);
  const head = `<tr>${COLS.slice(0, 7).map((c) => `<th>${c}</th>`).join("")}</tr>`;
  const body = `<tr>${[660, 630, 600, 570, 540, 540, 540]
    .map((v, ci) => `<td class="${ci === c3 ? "hl" : ""}">${fmt(v)}</td>`)
    .join("")}</tr>`;
  return `<table class="ref">${head}${body}</table>`;
}
function dtIfr(crew, cls) {
  const rows = [
    [1, [960, 900, 840]],
    [2, [1020, 960, 900]],
  ];
  const head = `<tr><th>Additional crew</th><th>Class 1</th><th>Class 2</th><th>Class 3</th></tr>`;
  const body = rows
    .map(
      ([cr, vals]) =>
        `<tr><td class="rowhead">${cr} extra</td>${vals
          .map((v, idx) => `<td class="${cr === crew && idx + 1 === cls ? "hl" : ""}">${fmt(v)}</td>`)
          .join("")}</tr>`
    )
    .join("");
  return `<table class="ref">${head}${body}</table>`;
}

// Build the applicable tables for one duty, with the resolved cell highlighted.
function renderDutyTables(duty, c) {
  const col = colIndex(duty.sectors);
  let out = "";
  if (c.state) {
    out += `<div><h4 class="dt-h">Table 1 — acclimatisation → ${c.state.code}</h4><div class="scroll-x">${dtTable1(c.state)}</div></div>`;
  }
  if (duty.ext === "inflightRest") {
    out += `<div><h4 class="dt-h">In-flight rest — class ${duty.restClass}, ${duty.addCrew} additional crew${
      duty.long9h && duty.sectors <= 2 ? " · +1h long-haul" : ""
    }</h4><div class="scroll-x">${dtIfr(duty.addCrew, duty.restClass)}</div></div>`;
  } else if (c.acclimatised) {
    const idx = table2RowIndex(c.reportMinForTable);
    const rowI = idx >= 0 ? idx : 12;
    out += `<div><h4 class="dt-h">Table 2 — acclimatised · report ${fmt(c.reportMinForTable)}${
      duty.ext === "extended" ? " (+1h extension)" : ""
    }</h4><div class="scroll-x">${dtTable2(rowI, col)}</div></div>`;
  } else {
    out += `<div><h4 class="dt-h">Table 3 — unknown state</h4><div class="scroll-x">${dtTable3(col)}</div></div>`;
  }
  return out;
}

// --- per-sector block times (legs) -------------------------------------
function readSectorsTrip() {
  return Math.max(1, Math.min(12, parseInt($("#t-sectors").value, 10) || 1));
}
function legInputRow(i, leg) {
  // Niet-ingevulde velden blijven leeg en tonen --:--, zodat een echte off-/on-block
  // om 00:00 niet verward wordt met "niet ingevuld" (zie readLegs).
  // Back-compat: an old saved leg has taxi-out/trip/taxi-in but no on-block.
  // Show the computed on-block so re-saving keeps the block time intact.
  const onDisplay =
    leg.on != null
      ? leg.on
      : leg.dep != null && (leg.taxiOut || leg.trip || leg.taxiIn)
        ? (leg.dep + (leg.taxiOut || 0) + (leg.trip || 0) + (leg.taxiIn || 0)) % 1440
        : null;
  const t = (name) => `value="${leg[name] != null ? fmt(leg[name]) : ""}"`;
  return `<div class="leg">
    <div class="leg-h">Sector ${i + 1}</div>
    <div class="row">
      <div><label class="sublabel">Off-block (departure) <span class="hint">— optional</span></label>
        <input type="time" class="leg-f hhmm" data-i="${i}" data-f="dep" ${t("dep")}></div>
      <div><label class="sublabel">On-block (arrival) <span class="hint">— optional</span></label>
        <input type="time" class="leg-f hhmm" data-i="${i}" data-f="on" value="${onDisplay != null ? fmt(onDisplay) : ""}"></div>
    </div>
  </div>`;
}
function renderLegsForm(sectors, legs) {
  legs = legs || [];
  let html = "";
  for (let i = 0; i < sectors; i++) html += legInputRow(i, legs[i] || {});
  $("#t-legs").innerHTML = html;
  $$("#t-legs .leg-f").forEach((el) => {
    const onLegEdit = () => {
      if (el.dataset.i === "0" && el.dataset.f === "dep") {
        offBlockTouched = true; // the user set the off-block by hand
        setAutoFilled(el, false); // typed by the user — no longer auto
        syncSignOn();
      }
      syncPlannedFromBlocks(); // off/on-blocks → Planned FDP
      renderTripPreview();
    };
    el.addEventListener("input", onLegEdit);
    el.addEventListener("change", onLegEdit); // iOS time wheel fires change on commit
  });
}
function readLegs() {
  const legs = [];
  const count = $$("#t-legs .leg").length;
  for (let i = 0; i < count; i++) legs[i] = {};
  $$("#t-legs .leg-f").forEach((el) => {
    const i = +el.dataset.i;
    legs[i] = legs[i] || {};
    // Leeg veld = niet ingevuld (null); een echte 00:00 blijft 0 (geldige tijd).
    legs[i][el.dataset.f] = parseHHMM(el.value);
  });
  return legs;
}
// Normalise a stored duty to a legs[] array (back-compat with the old single taxi fields).
function dutyLegs(duty) {
  if (duty.legs && duty.legs.length) return duty.legs;
  if (duty.taxiOut || duty.trip || duty.taxiIn) return [{ taxiOut: duty.taxiOut, trip: duty.trip, taxiIn: duty.taxiIn }];
  return [];
}
// Block time (off-blocks → on-blocks) for one sector. Prefer the entered
// on-block; fall back to the old taxi-out + trip + taxi-in breakdown so saved
// trips from before the on-block field keep working. Wrap across midnight.
function legBlock(l) {
  if (l.dep != null && l.on != null) return (((l.on - l.dep) % 1440) + 1440) % 1440;
  return (l.taxiOut || 0) + (l.trip || 0) + (l.taxiIn || 0);
}
// Per EASA ORO.FTL.105(13), "flight time" for aeroplanes is the block time
// (off-block → on-block), so the CS FTL.1.205(c)(4) ">9h continuous flight time"
// check uses legBlock directly.

// Compute one duty's FDP + acclimatisation relative to the trip reference instant.
function computeDuty(homeAp, mode, duty, refInstant, tripPostMin = 30, preHomeMin = 60, preOutMin = 60) {
  const depAp = resolveAirport(duty.dep);
  const arrAp = resolveAirport(duty.arr);
  const [y, mo, d] = (duty.date || todayISO()).split("-").map(Number);
  // Pre-flight / sign-on time depends on the departure location: longer at home
  // base, shorter at an outstation. Chosen automatically from the From airport.
  const homeCode = homeAp && homeAp.code ? homeAp.code : "";
  const depCode = (duty.dep || "").trim().toUpperCase();
  const atHome = !!(depCode && homeCode && depCode === homeCode);
  // The Report time is the authoritative sign-on. The pre-flight / sign-on is
  // then just the gap to the first off-blocks (report → off-blocks), derived for
  // display. The home/outstation defaults only pre-fill the Report in the form.
  const dLegs = dutyLegs(duty);
  const firstDep = dLegs[0] && dLegs[0].dep != null ? dLegs[0].dep : null;
  const signOnMin =
    duty.time != null
      ? duty.time
      : firstDep != null
        ? (((firstDep - (atHome ? preHomeMin : preOutMin)) % 1440) + 1440) % 1440
        : 0;
  const preMin = firstDep != null ? (((firstDep - signOnMin) % 1440) + 1440) % 1440 : null;
  const rh = Math.floor(signOnMin / 60);
  const rm = signOnMin % 60;
  const reportInstant =
    mode === "UTC" || !depAp || depAp.missing
      ? new Date(Date.UTC(y, mo - 1, d, rh, rm))
      : localToInstant(depAp.z, y, mo, d, rh, rm);

  let acclimatised = true;
  let reportMinForTable = signOnMin;
  let state = null;
  let timeDiffHours = null;
  let elapsedMin = null;
  let withinBand = false;
  let refIsHome = false;
  if (homeAp && !homeAp.missing && depAp && !depAp.missing) {
    const homeClock = localClock(homeAp.z, reportInstant);
    const depClock = localClock(depAp.z, reportInstant);
    if (homeClock && depClock) {
      timeDiffHours = (depClock.offsetMin - homeClock.offsetMin) / 60;
      elapsedMin = refInstant ? Math.max(0, Math.round((reportInstant - refInstant) / 60000)) : 0;
      state = acclimatisationState({ timeDiffHours, elapsedMin });
      acclimatised = state.code !== "X";
      // GM1 ORO.FTL.105(2): within the 2 h band around the home (reference) time
      // the reference time is the LOCAL reporting time; the home reference applies
      // only to a state-B duty more than 2 h away (Table 1 is for a diff > 2 h).
      withinBand = Math.abs(foldTzDiff(timeDiffHours)) <= 2;
      refIsHome = state.code === "B" && !withinBand;
      reportMinForTable = refIsHome ? homeClock.min : depClock.min;
    }
  }

  // Planned on-blocks from the entered block schedule, giving the derived FDP
  // = sign-on → last on-blocks. Unwrap each sector's off-block onto a continuous
  // timeline anchored at sign-on, so a duty crossing midnight keeps its correct
  // ordering: a 05:07 off-block after a 20:00 sign-on is the next day (+1440).
  const depAbs = [];
  {
    let floor = signOnMin; // an off-block can't precede sign-on or the prior on-block
    dLegs.forEach((l, i) => {
      if (l.dep == null) { depAbs[i] = null; return; }
      let a = l.dep;
      while (a < floor) a += 1440;
      depAbs[i] = a;
      floor = a + legBlock(l);
    });
  }
  const lastLeg = dLegs[dLegs.length - 1];
  const lastDepAbs = depAbs.length ? depAbs[depAbs.length - 1] : null;
  const scheduleFdpMin =
    lastLeg && lastDepAbs != null && legBlock(lastLeg) > 0 ? lastDepAbs + legBlock(lastLeg) - signOnMin : null;
  // FDP for the within-limits check and rest: manual planned wins, else the
  // derived on-block schedule (so entering off/on-blocks computes the FDP itself).
  const effPlanned = duty.planned != null ? duty.planned : scheduleFdpMin;

  // CS FTL.1.205(c)(4): +1h is allowed only for an in-flight-rest (augmented) FDP
  // of at most 2 sectors that includes one sector of >9h flight time (block time,
  // off-block → on-block). Auto-detect it from the entered off/on-blocks.
  const autoLong9h =
    duty.ext === "inflightRest" && (duty.sectors || 0) <= 2 && dLegs.some((l) => legBlock(l) > 540);

  const res = computeFDP({
    reportMin: reportMinForTable,
    acclimatised,
    sectors: duty.sectors,
    extension: duty.ext,
    restClass: duty.restClass,
    additionalCrew: duty.addCrew,
    longSector9h: duty.long9h, // the checkbox is auto-selected when eligible; see syncLong9hAuto
    breakMin: duty.breakMin,
    splitPrePostMin: duty.splitPpf,
    breakStartMin: duty.breakStart,
    suitableAccommodation: duty.suitableAcc,
    plannedFdpMin: effPlanned,
    commandersDiscretion: !!duty.cd,
    cdCapMin: duty.cd ? duty.cdCap : null,
  });
  // Manual/derived planned FDP wins; else the regulatory max.
  const fdpMin = effPlanned != null ? effPlanned : res.maxFDPMinutes;
  const postMin = tripPostMin; // trip-wide sign-off time, applied to every duty
  const dutyPeriodMin = fdpMin + postMin; // ORO.FTL.235 rest is based on the duty period
  const endInstant = new Date(reportInstant.getTime() + dutyPeriodMin * 60000); // sign-off = when rest starts
  const arrInstant = new Date(reportInstant.getTime() + fdpMin * 60000); // ≈ last on-blocks

  // Daylight-saving / UTC-offset jump during the duty: if any involved zone's
  // offset differs between sign-on and sign-off, the local off/on-block clocks
  // shift by an hour mid-duty (e.g. a duty crossing the DST switch) — flag it.
  const dstJumps = [];
  [depAp, arrAp, homeAp].forEach((ap) => {
    if (!ap || ap.missing) return;
    const o1 = tzOffsetMinutes(ap.z, reportInstant);
    const o2 = tzOffsetMinutes(ap.z, endInstant);
    if (o1 == null || o2 == null || o1 === o2) return;
    if (!dstJumps.some((j) => j.code === ap.code)) dstJumps.push({ code: ap.code, from: o1, to: o2 });
  });

  // Latest off-blocks for the max FDP. The last sector's latest on-blocks is fixed
  // (= report + max FDP), so its latest off-blocks needs only the last sector's
  // block time. Given a planned departure per sector, the whole schedule shifts
  // rigidly, so the slack (buffer) is the same for every sector:
  //   slack = latest off-blocks(last) − planned departure(last)
  //   latest off-blocks(sector i) = planned departure(i) + slack
  // When commander's discretion is applied, the latest on/off-blocks extend to
  // the CD maximum; otherwise they use the normal planning max.
  const effMax = duty.cd && res.cdMaxMinutes != null ? res.cdMaxMinutes : res.maxFDPMinutes;
  const legs = dLegs;
  const clock = (m) => (((m % 1440) + 1440) % 1440);
  let schedule = null;
  let offBlocksMin = null;
  let slackMin = null;
  if (legs.length && legs.some((l) => legBlock(l) > 0)) {
    const N = legs.length;
    const blockLast = legBlock(legs[N - 1]);
    const latestOnLast = signOnMin + effMax; // continuous minutes from sign-on
    const latestOffLast = latestOnLast - blockLast; // needs only the last sector
    const depLastAbs = depAbs[N - 1]; // unwrapped, same timeline as latestOffLast
    slackMin = depLastAbs != null ? latestOffLast - depLastAbs : null;
    schedule = legs.map((l, i) => {
      const b = legBlock(l);
      const plannedOn = depAbs[i] != null ? depAbs[i] + b : null;
      let latestOff;
      if (i === N - 1) latestOff = latestOffLast;
      else latestOff = slackMin != null && depAbs[i] != null ? depAbs[i] + slackMin : null;
      return {
        dep: l.dep,
        plannedOn: plannedOn != null ? clock(plannedOn) : null,
        latestOff: latestOff != null ? clock(latestOff) : null,
      };
    });
    offBlocksMin = clock(latestOffLast); // headline = last sector latest off-blocks
  }

  return { depAp, arrAp, reportInstant, endInstant, arrInstant, acclimatised, reportMinForTable, state, withinBand, refIsHome, res, fdpMin, scheduleFdpMin, postMin, dutyPeriodMin, legs, schedule, slackMin, offBlocksMin, effMaxMinutes: effMax, reportMin: signOnMin, preMin, atHome, dstJumps, elapsedMin, timeDiffHours, autoLong9h };
}

function renderDutyCard(duty, c, i) {
  const st = c.state ? c.state.code : null;
  const isUTC = duty.modeLabel === "Z";
  const cdOn = duty.cd && c.res.cdMaxMinutes != null; // commander's discretion applied
  const ct = (m) => fmt(((m % 1440) + 1440) % 1440) + (isUTC ? " Z" : ""); // clock time (+Z in UTC)
  const pill = st ? `<span class="duty-pill ${st.toLowerCase()}">${st}</span>` : "";
  const route = `${c.depAp && !c.depAp.missing ? c.depAp.code : duty.dep || "—"} → ${
    c.arrAp && !c.arrAp.missing ? c.arrAp.code : duty.arr || "—"
  }`;
  const extLabel = { none: "Standard", extended: "+1h", inflightRest: "In-flight rest", split: "Split duty" }[duty.ext] || "";
  const meta = [
    `Sign-on ${fmt(c.reportMin)} ${duty.modeLabel}`,
    c.preMin != null ? `pre +${fmt(c.preMin)}` : "",
    `${duty.sectors} sector${duty.sectors > 1 ? "s" : ""}`,
    extLabel && extLabel !== "Standard" ? extLabel : "",
    c.postMin ? `sign-off +${fmt(c.postMin)}` : "",
  ]
    .filter(Boolean)
    .map((x) => `<span>${x}</span>`)
    .join("");

  let verdict = "";
  const v = c.res.verdict;
  if (v && v.state === "ok") verdict = `<div class="duty-verdict ok">✓ Planned ${fmt(v.plannedFdpMin)} within ${fmt(c.res.maxFDPMinutes)}</div>`;
  else if (v && v.state === "cd") verdict = `<div class="duty-verdict cd">⚠ Planned ${fmt(v.plannedFdpMin)} needs commander's discretion</div>`;
  else if (v && v.state === "bad") verdict = `<div class="duty-verdict bad">✕ Planned ${fmt(v.plannedFdpMin)} exceeds by ${fmt(v.over)}</div>`;

  const dstWarn =
    c.dstJumps && c.dstJumps.length
      ? `<div class="duty-dst">⚠ Clock change during this duty — ${c.dstJumps
          .map((j) => `${j.code} ${utcOffsetLabel(j.from)}→${utcOffsetLabel(j.to)}`)
          .join(", ")}. Local off/on-block times shift accordingly; double-check your clocks.</div>`
      : "";

  return `<div class="duty-item" data-id="${duty.id}">
    <div class="dh"><span class="dt">Duty ${i + 1} · ${fmtDate(duty.date)} ${pill}</span>
      <span class="dh-actions">
        <button class="edit" data-id="${duty.id}" aria-label="edit duty" title="Edit">✎</button>
        <button class="del" data-id="${duty.id}" aria-label="remove duty" title="Remove">×</button>
      </span></div>
    <div class="duty-route">${route}</div>
    <div class="duty-meta">${meta}</div>
    <div class="duty-fig">
      <div class="fig"><div class="k">Max FDP${cdOn ? " (CD)" : ""}</div><div class="v">${fmt(c.effMaxMinutes)}</div></div>
      <div class="fig"><div class="k">Latest on-blocks${cdOn ? " (CD)" : ""}</div><div class="v">${ct(c.reportMin + c.effMaxMinutes)}</div></div>
      ${
        duty.planned
          ? `<div class="fig"><div class="k">Planned FDP</div><div class="v">${fmt(duty.planned)}</div></div>`
          : c.scheduleFdpMin != null
            ? `<div class="fig"><div class="k">FDP (on-blocks)</div><div class="v">${fmt(c.scheduleFdpMin)}</div></div>`
            : ""
      }
    </div>
    ${c.schedule && c.schedule.length ? renderLegSchedule(c.schedule, c.slackMin, isUTC, cdOn) : ""}
    ${
      cdOn
        ? `<div class="cd-line">Incl. commander's discretion <strong>+${fmt(c.res.cdCapMinutes)}</strong> <span class="cd-plus">(normal max ${fmt(c.res.maxFDPMinutes)})</span>${
            duty.cdCap != null && duty.cdCap > c.res.cdCapMinutes ? ` <span class="cd-plus">· capped at regulatory max ${fmt(c.res.cdCapRegMinutes)}</span>` : ""
          }</div>`
        : ""
    }
    ${
      duty.ext === "inflightRest" && duty.long9h && duty.sectors <= 2
        ? `<div class="cd-line">Incl. <strong>+1h long-haul augmentation</strong> <span class="cd-plus">(base ${fmt(c.res.maxFDPMinutes - 60)})</span></div>`
        : ""
    }
    ${verdict}
    ${dstWarn}
    <button class="duty-ref" data-id="${duty.id}" data-i="${i}">📖 Reference tables</button>
  </div>`;
}

function slackBanner(slack, style = "") {
  if (slack == null) return "";
  const ok = slack >= 0;
  return `<div class="ls-slack ${ok ? "ok" : "bad"}"${style ? ` style="${style}"` : ""}>${
    ok ? `Buffer +${fmt(slack)} ✓` : `Exceeds FDP by ${fmt(-slack)} ✕`
  }</div>`;
}
function renderLegSchedule(sched, slack, isUTC = false, cd = false) {
  const neg = slack != null && slack < 0;
  const z = isUTC ? " Z" : "";
  const head = `<div class="ls-row ls-head"><span class="s"></span><span class="d">actual</span><span class="arr"></span><span class="lo">limit</span></div>`;
  const rows = sched
    .map(
      (s, i) =>
        `<div class="ls-row"><span class="s">Sector ${i + 1}</span><span class="d">${
          s.dep != null ? fmt(s.dep) + z : "—"
        }</span><span class="arr">→</span><span class="lo${neg ? " neg" : ""}">${
          s.latestOff != null ? fmt(s.latestOff) + z : "—"
        }</span></div>`
    )
    .join("");
  return `<div class="leg-sched"><div class="ls-h">Latest off-block per sector${cd ? " (with CD)" : ""}</div><div class="ls-rows">${head}${rows}</div>${slackBanner(slack)}</div>`;
}

function renderRest(reqMin, availMin, restHome, dutyPeriodMin, postMin) {
  const loc = restHome ? "home base" : "away";
  const basis = `<small class="rest-note">from sign-off (on-blocks +${fmt(postMin)}) · required rest = the greater of the last duty period (${fmt(dutyPeriodMin)}) or ${restHome ? "12:00 (home base)" : "10:00"}</small>`;
  if (availMin == null || isNaN(availMin)) {
    return `<div class="rest-conn na"><span class="ri">🛌</span><span class="rtxt">Rest required <strong>${fmt(reqMin)}</strong> (${loc})${basis}</span></div>`;
  }
  const ok = availMin >= reqMin;
  return `<div class="rest-conn ${ok ? "ok" : "bad"}"><span class="ri">🛌</span>
    <span class="rtxt">Rest <strong>${fmt(availMin)}</strong> available · required <strong>${fmt(reqMin)}</strong> (${loc})${basis}</span>
    <span>${ok ? "✓" : "✕ short"}</span></div>`;
}

// Jump to the Reference tab with this duty's applicable cells highlighted
// (Table 1 acclimatisation, then Table 2/3 or the in-flight-rest table).
function showDutyReferences(duty, c, i) {
  $$("#tbl1 td.hl").forEach((td) => td.classList.remove("hl"));
  const ctx1 = $("#ref-context-t1");
  if (c.state) {
    const cell = $(`#tbl1 td[data-t1="${c.state.row}-${c.state.col}"]`);
    if (cell) cell.classList.add("hl");
    ctx1.textContent = `Duty ${i + 1}: ${duty.dep || "—"} → state ${c.state.code}.`;
  } else {
    ctx1.textContent = "No route resolved for this duty — enter airports to highlight Table 1.";
  }
  highlightReference({
    sectors: duty.sectors,
    reportMin: c.reportMinForTable,
    acclimatised: c.acclimatised,
    extension: duty.ext,
    additionalCrew: duty.addCrew,
    restClass: duty.restClass,
    longSector9h: duty.long9h,
  });
  // Explain how the reference time (the "Start of FDP" row) is built up.
  if (c.state && c.acclimatised && duty.ext !== "inflightRest") {
    const trip = loadTrip();
    const homeAp = resolveAirport(trip.home);
    const refZone = c.refIsHome ? homeAp : c.depAp; // reference time zone actually used
    const refCode = refZone && refZone.code ? refZone.code : "—";
    const off = refZone && !refZone.missing ? tzOffsetMinutes(refZone.z, c.reportInstant) : null;
    const offLbl = off != null ? utcOffsetLabel(off) : "";
    const depCode = c.depAp && !c.depAp.missing ? c.depAp.code : duty.dep || "—";
    const homeCode = homeAp && homeAp.code ? homeAp.code : "home";
    const modeLabel = duty.modeLabel || (trip.mode === "UTC" ? "Z" : "LT");
    const elapsed = c.elapsedMin != null ? `${fmt(c.elapsedMin)} since home report` : "";
    const why = c.withinBand
      ? `${depCode} within 2 h of ${homeCode} → acclimatised, reference = local time (GM1 ORO.FTL.105(2))`
      : c.refIsHome
        ? `${elapsed ? `${elapsed}, ` : ""}over 2 h but within 48 h → still acclimatised to home ${refCode}`
        : `${elapsed ? `${elapsed}, ` : ""}over 48 h → re-acclimatised to the local zone ${refCode}`;
    $("#ref-context").innerHTML =
      `Reference time <strong>${fmt(c.reportMinForTable)}</strong> = report ${fmt(c.reportMin)} ${modeLabel} at ${depCode}` +
      ` → ${refCode} local (${offLbl}), ${why}. ${duty.sectors} sector${duty.sectors > 1 ? "s" : ""}.`;
  }
  // In-flight rest: spell out the base table value and the +1h long-haul
  // augmentation, since the table cell shows only the base (e.g. 16:00 → 17:00).
  if (duty.ext === "inflightRest") {
    const augApplies = !!duty.long9h && duty.sectors <= 2;
    const total = c.res.maxFDPMinutes;
    const base = augApplies ? total - 60 : total;
    $("#ref-context-ifr").innerHTML =
      `Class ${duty.restClass}, ${duty.addCrew} additional crew → table value <strong>${fmt(base)}</strong>` +
      (augApplies
        ? ` + 1 h long-haul augmentation = <strong>${fmt(total)}</strong> max FDP (1 sector &gt; 9 h, ≤ 2 sectors).`
        : duty.long9h
          ? `. Long-haul +1h <strong>not applied</strong> — only with ≤ 2 sectors.`
          : ` max FDP.`);
  }
  $$("nav.tabs button").forEach((b) => b.classList.remove("active"));
  $('nav.tabs button[data-view="ref"]').classList.add("active");
  $$("section.view").forEach((v) => v.classList.remove("active"));
  $("#view-ref").classList.add("active");
  window.scrollTo({ top: 0 });
}

// Render the trip as a single vertical stack of duty blocks. The duty being
// built or edited shows as the expanded form (#t-form-card) in its own slot;
// every other duty shows as a collapsed summary. Duties before the form render
// into #trip-before, those after into #trip-after, so resetting their innerHTML
// never touches the live form node.
function renderTrip() {
  const trip = loadTrip();
  const homeAp = resolveAirport(trip.home);
  showApInfo("t-home", trip.home ? homeAp : null, new Date());
  setFormTitle();
  const before = $("#trip-before");
  const after = $("#trip-after");

  // Compute every duty's context up front (so connectors can look ahead).
  const modeLabel = trip.mode === "UTC" ? "Z" : "LT";
  tripCtx = {};
  const cs = [];
  const refInstant = trip.duties.length
    ? computeDuty(homeAp, trip.mode, trip.duties[0], null, trip.postMin, trip.preHomeMin, trip.preOutMin).reportInstant
    : null;
  trip.duties.forEach((duty, i) => {
    duty.modeLabel = modeLabel;
    const c = computeDuty(homeAp, trip.mode, duty, refInstant, trip.postMin, trip.preHomeMin, trip.preOutMin);
    tripCtx[duty.id] = { duty, c };
    cs[i] = c;
  });

  // Rest connector between duty i and duty i+1.
  const restConn = (i) => {
    const duty = trip.duties[i];
    const c = cs[i];
    const next = cs[i + 1];
    const req = minRest({ prevDutyMin: c.dutyPeriodMin, homeBase: duty.restHome }).minutes;
    const avail = Math.round((next.reportInstant - c.endInstant) / 60000);
    return renderRest(req, avail, duty.restHome, c.dutyPeriodMin, c.postMin);
  };

  // The form sits in the edited duty's slot, or at the end for a new duty.
  const editIdx = editingId ? trip.duties.findIndex((d) => d.id === editingId) : -1;
  const n = trip.duties.length;
  const last = n - 1;

  let beforeHTML = "";
  let afterHTML = "";
  if (editIdx >= 0) {
    // Duties before the edited one (+ connector into the form).
    for (let i = 0; i < editIdx; i++) {
      beforeHTML += renderDutyCard(trip.duties[i], cs[i], i);
      beforeHTML += restConn(i); // i+1 ≤ editIdx always exists
    }
    // Duties after the edited one (connector out of the form first).
    if (editIdx < last) afterHTML += restConn(editIdx);
    for (let i = editIdx + 1; i < n; i++) {
      afterHTML += renderDutyCard(trip.duties[i], cs[i], i);
      if (i < last) afterHTML += restConn(i);
    }
  } else {
    // Composing a new duty: all saved duties render above the form, no
    // speculative connector to the not-yet-saved duty.
    for (let i = 0; i < n; i++) {
      beforeHTML += renderDutyCard(trip.duties[i], cs[i], i);
      if (i < last) beforeHTML += restConn(i);
    }
  }
  before.innerHTML = beforeHTML;
  after.innerHTML = afterHTML;

  // Show the form only while composing a new duty or editing an existing one;
  // the "+ Add new duty" button sits below the stack and hides while composing.
  const formActive = composing || editIdx >= 0;
  $("#t-form-card").classList.toggle("hidden", !formActive);
  $("#t-new").classList.toggle("hidden", composing);

  // Wire the summary blocks' action buttons across both containers.
  $$("#trip-before .del, #trip-after .del").forEach((b) =>
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      if (editingId === b.dataset.id) exitEditMode();
      removeDuty(b.dataset.id);
      renderTrip();
    })
  );
  $$("#trip-before .edit, #trip-after .edit").forEach((b) =>
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      enterEditMode(b.dataset.id);
    })
  );
  // Reference button: jump to the Reference tab with this duty's cells highlighted.
  $$("#trip-before .duty-ref, #trip-after .duty-ref").forEach((b) =>
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = b.dataset.id;
      if (tripCtx[id]) showDutyReferences(tripCtx[id].duty, tripCtx[id].c, +b.dataset.i);
    })
  );

  renderSavedTrips();
}

// --- Saved trips (named snapshots) -----------------------------------------
let savedConfirmTimer = null;
function resetSavedConfirm() {
  clearTimeout(savedConfirmTimer);
  document.querySelectorAll("#t-saved-list [data-label]").forEach((b) => {
    b.dataset.confirm = "";
    b.classList.remove("danger");
    b.textContent = b.dataset.label;
  });
}

function renderSavedTrips() {
  const host = $("#t-saved-list");
  if (!host) return;
  const list = loadTrips();
  if (!list.length) {
    host.innerHTML = `<p class="hint" style="margin-top:10px;">No saved trips yet — build a trip below, then save it here.</p>`;
    return;
  }
  host.innerHTML = list
    .map((t) => {
      const n = t.trip && t.trip.duties ? t.trip.duties.length : 0;
      const when = new Date(t.savedAt);
      const w = isNaN(when.getTime()) ? "" : when.toLocaleDateString();
      return `<div class="saved-trip" data-id="${t.id}">
        <div class="st-meta"><span class="st-name"></span><span class="hint">${n} dut${n === 1 ? "y" : "ies"}${w ? " · " + w : ""}</span></div>
        <div class="st-actions">
          <button class="ghost st-load" data-id="${t.id}" data-label="Load">Load</button>
          <button class="ghost st-del" data-id="${t.id}" data-label="Delete">Delete</button>
        </div>
      </div>`;
    })
    .join("");
  // Names via textContent (never innerHTML) so a user-entered name can't inject markup.
  host.querySelectorAll(".saved-trip").forEach((el) => {
    const t = list.find((x) => x.id === el.dataset.id);
    el.querySelector(".st-name").textContent = t ? t.name : "";
  });
  // Load — two-step confirm (it replaces the current working trip).
  host.querySelectorAll(".st-load").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.confirm === "1") {
        resetSavedConfirm();
        loadNamedTrip(b.dataset.id);
        exitEditMode(); // re-render from the freshly loaded trip
        return;
      }
      resetSavedConfirm();
      b.dataset.confirm = "1";
      b.classList.add("danger");
      b.textContent = "Load — replaces current";
      savedConfirmTimer = setTimeout(resetSavedConfirm, 3500);
    })
  );
  // Delete — two-step confirm.
  host.querySelectorAll(".st-del").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.confirm === "1") {
        deleteNamedTrip(b.dataset.id);
        renderSavedTrips();
        return;
      }
      resetSavedConfirm();
      b.dataset.confirm = "1";
      b.classList.add("danger");
      b.textContent = "Tap to delete";
      savedConfirmTimer = setTimeout(resetSavedConfirm, 3500);
    })
  );
}

// Read the "add duty" form into a duty object.
function readDutyForm() {
  return {
    date: $("#t-date").value || todayISO(),
    time: parseHHMM($("#t-time").value) ?? 0,
    dep: $("#t-dep").value.trim().toUpperCase(),
    arr: $("#t-arr").value.trim().toUpperCase(),
    sectors: Math.max(1, Math.min(12, parseInt($("#t-sectors").value, 10) || 1)),
    ext: $("#t-ext").value,
    restClass: parseInt($("#t-restClass").value, 10),
    addCrew: parseInt($("#t-addCrew").value, 10),
    long9h: $("#t-long9h").checked,
    breakMin: parseInt($("#t-breakMin").value, 10) || 0,
    splitPpf: parseInt($("#t-splitPpf").value, 10) || 30,
    breakStart: parseHHMM($("#t-breakStart").value), // leeg = null; echte 00:00 = 0
    suitableAcc: $("#t-suitableAcc").checked,
    planned: parseHHMM($("#t-planned").value) || null,
    cd: $("#t-cd").checked,
    cdCap: parseHHMM($("#t-cdCap").value) || null,
    legs: readLegs(),
    restHome: $("#t-restHome").checked,
    // Remember which fields the app filled in itself, so re-opening the duty
    // keeps them auto (red, live-updating) instead of freezing them.
    offAuto: (() => {
      const e = document.querySelector('#t-legs .leg-f[data-i="0"][data-f="dep"]');
      return !!(e && e.classList.contains("auto-filled"));
    })(),
    plannedAuto: $("#t-planned").classList.contains("auto-filled"),
  };
}

// Default CD margin = the regulatory max from the basic (b) FDP: 3:00 augmented
// (in-flight rest), 1:00 with the +1h operator's extension (only 1h left), else
// 2:00 (ORO.FTL.205(f)(1)(i) / GM1 / EASA FAQ 47599).
function cdDefaultMin() {
  const v = $("#t-ext").value;
  if (v === "inflightRest") return 180;
  if (v === "extended") return 60;
  return 120;
}
function toggleTripOptions() {
  const v = $("#t-ext").value;
  $("#t-opt-inflight").classList.toggle("hidden", v !== "inflightRest");
  $("#t-opt-split").classList.toggle("hidden", v !== "split");
  const cd = $("#t-cd").checked;
  $("#t-opt-cd").classList.toggle("hidden", !cd);
  // Pre-fill the margin with the regulatory max; leave a custom value alone
  // (the canonical defaults 1:00 / 2:00 / 3:00 are treated as not-yet-customised).
  const cap = $("#t-cdCap");
  const cur = parseHHMM(cap.value);
  if (cd && (cur == null || cur === 60 || cur === 120 || cur === 180)) cap.value = fmt(cdDefaultMin());
}

// Rest at home base iff the duty ends at home base — i.e. the To airport (the
// last sector's destination) equals the home base. Derived automatically from
// the airport fields; still manually overridable for edge cases (positioning).
function syncRestHome() {
  const arr = $("#t-arr").value.trim().toUpperCase();
  const home = $("#t-home").value.trim().toUpperCase();
  $("#t-restHome").checked = !!(arr && home && arr === home);
}

// Sign-on helper: with a first-sector departure, set the report/sign-on time to
// pre-flight minutes before it — home-base or outstation value by the From field.
function syncSignOn() {
  if (reportTouched) return; // the user set the Report by hand — leave it; pre-flight is derived
  const el = document.querySelector('#t-legs .leg-f[data-i="0"][data-f="dep"]');
  if (!el) return;
  const firstDep = parseHHMM(el.value); // leeg = null; een echte 00:00 blijft 0
  if (firstDep == null) return;
  const dep = $("#t-dep").value.trim().toUpperCase();
  const home = $("#t-home").value.trim().toUpperCase();
  const preHome = Math.max(0, parseInt($("#t-preflight-home").value, 10) || 0);
  const preOut = Math.max(0, parseInt($("#t-preflight-out").value, 10) || 0);
  const pre = dep && home && dep === home ? preHome : preOut;
  $("#t-time").value = fmt((((firstDep - pre) % 1440) + 1440) % 1440);
  setAutoFilled($("#t-time"), true);
}

// Live preview of the duty being built (before adding it).
function renderTripPreview() {
  syncLong9hAuto(); // auto-select the +1h checkbox before reading the form
  const trip = loadTrip();
  const homeAp = resolveAirport($("#t-home").value);
  const mode = segValue("t-mode") || "LT";
  const postMin = Math.max(0, parseInt($("#t-postflight").value, 10) || 0);
  const preHomeMin = Math.max(0, parseInt($("#t-preflight-home").value, 10) || 0);
  const preOutMin = Math.max(0, parseInt($("#t-preflight-out").value, 10) || 0);
  const duty = readDutyForm();
  // reference = first existing duty, else this duty itself
  let refInstant = null;
  if (trip.duties.length) refInstant = computeDuty(homeAp, mode, trip.duties[0], null, postMin, preHomeMin, preOutMin).reportInstant;
  const c = computeDuty(homeAp, mode, duty, refInstant, postMin, preHomeMin, preOutMin);
  showApInfo("t-dep", $("#t-dep").value ? c.depAp : null, c.reportInstant);
  // Destination offset at arrival time (not departure) — matters across a DST switch.
  showApInfo("t-arr", $("#t-arr").value ? c.arrAp : null, c.arrInstant);
  showApInfo("t-home", $("#t-home").value ? homeAp : null, c.reportInstant);
  const z = mode === "UTC" ? " Z" : "";
  const ct = (m) => fmt(((m % 1440) + 1440) % 1440) + z;
  const cdOn = duty.cd && c.res.cdMaxMinutes != null;
  const st = c.state ? ` · state ${c.state.code}` : "";
  const ob = c.offBlocksMin != null ? ` · latest off-blocks ${ct(c.offBlocksMin)}` : "";
  const onLbl = cdOn ? "latest on-blocks (CD)" : "latest on-blocks";
  const son = ` · sign-on ${ct(c.reportMin)}`;
  const dst =
    c.dstJumps && c.dstJumps.length
      ? `<div class="pv-dst">⚠ Clock change during this duty — ${c.dstJumps
          .map((j) => `${j.code} ${utcOffsetLabel(j.from)}→${utcOffsetLabel(j.to)}`)
          .join(", ")}</div>`
      : "";
  const preInfo = $("#t-pre-info");
  if (preInfo)
    preInfo.textContent =
      c.preMin != null ? `Pre-flight / sign-on: +${fmt(c.preMin)} (Report → off-blocks)` : "";
  const autoHint = $("#t-long9h-auto");
  if (autoHint)
    autoHint.textContent = c.autoLong9h
      ? duty.long9h
        ? "+1h augmentation selected — a sector > 9h flight time (≤ 2 sectors). Turn off if not usable."
        : "+1h not applied — tick to use the long-haul augmentation (sector > 9h flight time, ≤ 2 sectors)."
      : "";
  $("#t-preview").innerHTML = `<div class="pv"><span>Max FDP${cdOn ? " (CD)" : ""}${st}</span><span class="pvv">${fmt(c.effMaxMinutes)}${son} · ${onLbl} ${ct(c.reportMin + c.effMaxMinutes)}${ob}</span></div>${dst}`;
}

function wireTrip() {
  const trip = loadTrip();
  if (trip.home) $("#t-home").value = trip.home;
  setSegValue("t-mode", trip.mode);
  $("#t-preflight-home").value = trip.preHomeMin;
  $("#t-preflight-out").value = trip.preOutMin;
  $("#t-postflight").value = trip.postMin;
  $("#t-date").value = todayISO();
  renderLegsForm(readSectorsTrip(), []);

  $("#t-postflight").addEventListener("input", () => {
    const t = loadTrip();
    saveTrip({ ...t, postMin: Math.max(0, parseInt($("#t-postflight").value, 10) || 0) });
    renderTrip();
  });
  const onPreInput = () => {
    const t = loadTrip();
    saveTrip({
      ...t,
      preHomeMin: Math.max(0, parseInt($("#t-preflight-home").value, 10) || 0),
      preOutMin: Math.max(0, parseInt($("#t-preflight-out").value, 10) || 0),
    });
    syncSignOn();
    renderTrip();
  };
  $("#t-preflight-home").addEventListener("input", onPreInput);
  $("#t-preflight-out").addEventListener("input", onPreInput);

  $("#t-ext").addEventListener("change", () => {
    toggleTripOptions();
    renderTripPreview();
  });
  $("#t-cd").addEventListener("change", () => {
    toggleTripOptions();
    renderTripPreview();
  });

  // sector stepper (rebuild the per-sector block-time inputs, keeping values)
  $$('[data-tstep]').forEach((b) =>
    b.addEventListener("click", () => {
      const input = $("#t-sectors");
      input.value = Math.min(12, Math.max(1, (parseInt(input.value, 10) || 1) + Number(b.dataset.tstep)));
      renderLegsForm(readSectorsTrip(), readLegs());
      renderTripPreview();
    })
  );
  $("#t-sectors").addEventListener("input", () => {
    renderLegsForm(readSectorsTrip(), readLegs());
    renderTripPreview();
  });

  // live preview + persist home/mode on changes (the +1h checkbox has its own
  // handler below so it can record an explicit user override)
  $$("#view-trip input, #view-trip select").forEach((el) => {
    if (el.id === "t-long9h") return;
    el.addEventListener("input", renderTripPreview);
  });
  $("#t-long9h").addEventListener("change", () => {
    long9hOverrideOff = currentLong9hEligible() && !$("#t-long9h").checked;
    renderTripPreview();
  });
  $("#t-mode").addEventListener("click", (e) => {
    if (e.target.closest("button")) {
      const t = loadTrip();
      saveTrip({ ...t, mode: segValue("t-mode") });
      renderTripPreview();
      renderTrip();
    }
  });
  $("#t-home").addEventListener("input", () => {
    const t = loadTrip();
    saveTrip({ ...t, home: $("#t-home").value.trim().toUpperCase() });
    syncRestHome();
    syncSignOn(); // home base vs outstation may now differ
    renderTrip();
  });
  // From decides home/outstation pre-flight → re-derive sign-on and off-block.
  $("#t-dep").addEventListener("input", () => {
    syncSignOn();
    syncOffBlock();
    syncPlannedFromBlocks();
    renderTripPreview();
  });
  const onReportEdit = () => {
    reportTouched = true; // hand-set Report wins over auto-fill
    setAutoFilled($("#t-time"), false); // the user typed it — no longer auto
    syncOffBlock(); // Report/sign-on → first off-block
    syncPlannedFromBlocks(); // off/on-blocks → Planned FDP
    renderTripPreview();
  };
  $("#t-time").addEventListener("input", onReportEdit);
  $("#t-time").addEventListener("change", onReportEdit);
  const onPlannedEdit = () => {
    plannedTouched = true; // hand-set Planned FDP wins over auto-fill
    setAutoFilled($("#t-planned"), false);
    renderTripPreview();
  };
  $("#t-planned").addEventListener("input", onPlannedEdit);
  $("#t-planned").addEventListener("change", onPlannedEdit);
  $("#t-arr").addEventListener("input", syncRestHome);

  // Persist the trip-wide settings (home / mode / pre / post) from the form.
  const persistTripSettings = () => {
    const t = loadTrip();
    saveTrip({
      ...t,
      home: $("#t-home").value.trim().toUpperCase(),
      mode: segValue("t-mode"),
      preHomeMin: Math.max(0, parseInt($("#t-preflight-home").value, 10) || 0),
      preOutMin: Math.max(0, parseInt($("#t-preflight-out").value, 10) || 0),
      postMin: Math.max(0, parseInt($("#t-postflight").value, 10) || 0),
    });
  };

  // Save: commit the current form and fold the duty into a collapsed block.
  $("#t-add").addEventListener("click", () => {
    persistTripSettings();
    if (editingId) updateDuty(editingId, readDutyForm());
    else if (composing) addDuty(readDutyForm());
    else return;
    exitEditMode(); // folds the duty in (form closes)
  });

  // Add new duty: open a fresh form for the next duty at the end of the stack.
  $("#t-new").addEventListener("click", () => {
    persistTripSettings();
    if (editingId) updateDuty(editingId, readDutyForm()); // keep an in-progress edit
    startComposing();
  });

  // Cancel: close the form without saving (edits revert to the stored duty).
  $("#t-cancel").addEventListener("click", () => {
    exitEditMode();
  });

  // Inline two-step confirm (no native confirm() — unreliable in standalone PWAs).
  let clearTimer = null;
  const resetClear = () => {
    clearTimeout(clearTimer);
    const b = $("#t-clear");
    b.dataset.confirm = "";
    b.classList.remove("danger");
    b.textContent = "Clear trip";
  };
  $("#t-clear").addEventListener("click", () => {
    const b = $("#t-clear");
    if (b.dataset.confirm === "1") {
      resetClear();
      clearTrip();
      startComposing(false); // empty trip reopens a fresh Duty 1 form
      return;
    }
    b.dataset.confirm = "1";
    b.classList.add("danger");
    b.textContent = "Tap again to clear";
    clearTimer = setTimeout(resetClear, 3000);
  });

  // Save the current trip under a name (overwrites a matching name).
  $("#t-save").addEventListener("click", () => {
    persistTripSettings(); // snapshot the latest home/mode/pre/post too
    if (editingId) updateDuty(editingId, readDutyForm()); // include an in-progress edit
    const nameEl = $("#t-save-name");
    const name = nameEl.value.trim() || "Trip " + new Date().toLocaleString();
    saveNamedTrip(name);
    nameEl.value = "";
    renderSavedTrips();
    const b = $("#t-save");
    b.textContent = "✓ Saved";
    setTimeout(() => (b.textContent = "💾 Save current trip"), 1500);
  });

  toggleTripOptions();
  syncRestHome();
  renderSavedTrips();
  // Empty trip opens a fresh Duty 1 form; otherwise start collapsed.
  if (trip.duties.length) exitEditMode();
  else startComposing(false);
}

// ---------------------------------------------------------------------------
// Persist / restore FDP inputs
function collectPersist() {
  return {
    homebase: $("#homebase").value,
    dep: $("#dep").value,
    arr: $("#arr").value,
    reportMode: segValue("report-mode"),
    reportDate: $("#report-date").value,
    tripStartDate: $("#trip-start-date").value,
    tripStartTime: $("#trip-start-time").value,
    report: $("#report").value,
    accl: segValue("accl"),
    sectors: $("#sectors").value,
    extension: segValue("extension"),
    restClass: $("#restClass").value,
    addCrew: $("#addCrew").value,
    long9h: $("#long9h").checked,
    breakMin: $("#breakMin").value,
    splitPpf: $("#splitPpf").value,
    breakStart: $("#breakStart").value,
    suitableAcc: $("#suitableAcc").checked,
    standby: segValue("standby"),
    standbyDur: $("#standbyDur").value,
    cd: $("#cd").checked,
    planned: $("#planned").value,
  };
}
function restorePersist() {
  const s = loadFdpInputs();
  if (!s) return;
  const setSeg = (id, v) => {
    const btn = $(`#${id} button[data-v="${v}"]`);
    if (btn) {
      $$(`#${id} button`).forEach((b) => b.classList.remove("on"));
      btn.classList.add("on");
    }
  };
  if (s.homebase) $("#homebase").value = s.homebase;
  if (s.dep) $("#dep").value = s.dep;
  if (s.arr) $("#arr").value = s.arr;
  if (s.reportMode) setSeg("report-mode", s.reportMode);
  if (s.reportDate) $("#report-date").value = s.reportDate;
  if (s.tripStartDate) $("#trip-start-date").value = s.tripStartDate;
  if (s.tripStartTime) $("#trip-start-time").value = s.tripStartTime;
  if (s.report) $("#report").value = s.report;
  if (s.accl) setSeg("accl", s.accl);
  if (s.sectors) $("#sectors").value = s.sectors;
  if (s.extension) {
    setSeg("extension", s.extension);
    toggleExtensionOptions(s.extension);
  }
  if (s.restClass) $("#restClass").value = s.restClass;
  if (s.addCrew) $("#addCrew").value = s.addCrew;
  $("#long9h").checked = !!s.long9h;
  if (s.breakMin) $("#breakMin").value = s.breakMin;
  if (s.splitPpf) $("#splitPpf").value = s.splitPpf;
  if (s.breakStart) $("#breakStart").value = s.breakStart;
  $("#suitableAcc").checked = s.suitableAcc !== false;
  if (s.standby) {
    setSeg("standby", s.standby);
    $("#opt-standby").classList.toggle("hidden", s.standby !== "home");
  }
  if (s.standbyDur) $("#standbyDur").value = s.standbyDur;
  $("#cd").checked = !!s.cd;
  if (s.planned) $("#planned").value = s.planned;
}

// ---------------------------------------------------------------------------
// Init
const today = () => new Date().toISOString().slice(0, 10);
$("#cum-ref").value = today();
$("#log-date").value = today();
$("#report-date").value = today();
$("#trip-start-date").value = today();
buildRefTables();
restorePersist();

// Uppercase IATA codes as they are typed (resolution is case-insensitive).
$$(".iata").forEach((el) =>
  el.addEventListener("input", () => {
    const p = el.selectionStart;
    el.value = el.value.toUpperCase();
    try { el.setSelectionRange(p, p); } catch {}
  })
);

// h:mm text fields: alleen nodig als een .hhmm-veld ooit een gewoon tekstveld is;
// de tijdvelden zijn nu type="time" (iOS-wieltjes) en leveren altijd geldige HH:MM.
document.addEventListener("input", (e) => {
  const el = e.target;
  if (!el || !el.classList || !el.classList.contains("hhmm")) return;
  if (el.type === "time") return;
  const cleaned = el.value.replace(/[^\d:]/g, "").slice(0, 5);
  if (cleaned !== el.value) el.value = cleaned;
});
document.addEventListener("change", (e) => {
  const el = e.target;
  if (!el || !el.classList || !el.classList.contains("hhmm")) return;
  if (el.type === "time") return;
  const v = parseHHMM(el.value);
  const norm = v == null ? "" : fmt(v);
  if (norm !== el.value) {
    el.value = norm;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
});

// iPad: an empty time field opens its wheel at the CURRENT time and renders a bit
// narrow. On focus, pre-fill a sensible start time so the wheel starts there and
// the box keeps its full size; on blur, revert to empty (--:--) when the user
// didn't pick anything, so a truly empty field stays distinguishable from a real 00:00.
function isTimeHhmm(el) {
  return el && el.classList && el.classList.contains("hhmm") && el.type === "time";
}
// Starting value for an empty block-time field, so tapping it opens the wheel near
// the previous chronological time (less scrolling): off-block 1 → Report; on-block i
// → its own off-block; off-block i → the previous sector's on-block. Falls back
// down the chain and finally to Report / 00:00 when earlier fields are still empty.
function legSeedMin(el) {
  const i = +el.dataset.i;
  const f = el.dataset.f;
  const legT = (k, g) => {
    const e = document.querySelector(`#t-legs .leg-f[data-i="${k}"][data-f="${g}"]`);
    return e ? parseHHMM(e.value) : null;
  };
  const report = parseHHMM(($("#t-time") || {}).value);
  const firstNonNull = (...vals) => {
    for (const v of vals) if (v != null) return v;
    return null;
  };
  if (f === "dep") {
    return i === 0 ? report : firstNonNull(legT(i - 1, "on"), legT(i - 1, "dep"), report);
  }
  // on-block: start at its own off-block, else the previous on-block, else Report
  return firstNonNull(legT(i, "dep"), legT(i - 1, "on"), report);
}
document.addEventListener("focusin", (e) => {
  const el = e.target;
  if (!isTimeHhmm(el)) return;
  if (el.value === "") {
    el.dataset.pending00 = "1"; // injected only to position the wheel
    const isLeg = el.classList.contains("leg-f") && el.dataset.i != null && el.dataset.f;
    const seed = isLeg ? legSeedMin(el) : null;
    el.value = seed != null ? fmt(seed) : "00:00";
  }
});
document.addEventListener(
  "input",
  (e) => {
    const el = e.target;
    if (el && el.dataset && el.dataset.pending00) delete el.dataset.pending00; // the user picked a time
  },
  true
);
document.addEventListener("focusout", (e) => {
  const el = e.target;
  if (!isTimeHhmm(el)) return;
  if (el.dataset.pending00) {
    delete el.dataset.pending00;
    el.value = ""; // untouched → keep it empty
  }
});

recalc();
calcRest();
wireTrip();

// Service worker (offline) — met automatische update.
if ("serviceWorker" in navigator) {
  // Als een nieuwe worker de controle overneemt, de pagina één keer
  // herladen zodat de verse app-shell (HTML/JS/CSS) meteen zichtbaar is.
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (reloaded) return;
    reloaded = true;
    window.location.reload();
  });

  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("sw.js")
      .then((reg) => {
        // Direct checken, en telkens als de app weer op de voorgrond komt.
        reg.update().catch(() => {});
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") reg.update().catch(() => {});
        });
        // Nieuwe worker geïnstalleerd → meteen activeren (zie skipWaiting in sw.js).
        reg.addEventListener("updatefound", () => {
          const sw = reg.installing;
          if (!sw) return;
          sw.addEventListener("statechange", () => {
            if (sw.state === "installed" && navigator.serviceWorker.controller) {
              // Er draaide al een oude worker: dwing de nieuwe naar voren.
              if (reg.waiting) reg.waiting.postMessage("skipWaiting");
            }
          });
        });
      })
      .catch(() => {});
  });
}

// Install hint
let deferredPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
  const tip = $("#install-tip");
  tip.innerHTML = '<button class="ghost" id="install-btn">📲 Install app on home screen</button>';
  $("#install-btn").addEventListener("click", async () => {
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    tip.textContent = "";
  });
});
