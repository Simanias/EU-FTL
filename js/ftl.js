// ftl.js — EASA Flight Time Limitations calculation engine (pure functions).
//
// Sources (Regulation (EU) No 965/2012, Subpart FTL / ORO.FTL + CS-FTL.1):
//   - ORO.FTL.205    Basic maximum daily FDP (Table 2 + unknown state Table 3)
//   - ORO.FTL.205(d) Extension without in-flight rest (+1h)
//   - CS FTL.1.205(c) Extension with in-flight rest (augmented crew)
//   - CS FTL.1.220   Split duty
//   - ORO.FTL.225 / CS FTL.1.225  Standby
//   - ORO.FTL.235    Minimum rest
//   - ORO.FTL.210    Cumulative limits
//
// NOTE: this is a decision-support aid, not an official source. Always verify
// against the operator's approved FTL scheme / OM-A. All times are in minutes.

// ---------------------------------------------------------------------------
// Window of Circadian Low (WOCL): 02:00 - 05:59
export const WOCL_START = 2 * 60; // 02:00
export const WOCL_END = 6 * 60; // 06:00 (exclusive => 05:59)

// Sector count -> column index in the tables (1-2,3,4,5,6,7,8,9,10+)
function sectorIndex(sectors) {
  if (sectors <= 2) return 0;
  if (sectors >= 10) return 8;
  return sectors - 2; // 3->1, 4->2, ... 9->7
}

// ---------------------------------------------------------------------------
// Table 2 — maximum daily FDP for ACCLIMATISED crew members (minutes).
// Rows keyed by start time of the FDP (local time at the reference point).
const TABLE_2 = [
  // { s: startMin, e: endMin(exclusive), f: [1-2,3,4,5,6,7,8,9,10+] }
  { s: 5 * 60, e: 5 * 60 + 15, f: [720, 690, 660, 630, 600, 570, 540, 540, 540] }, // 05:00-05:14
  { s: 5 * 60 + 15, e: 5 * 60 + 30, f: [735, 705, 675, 645, 615, 585, 555, 540, 540] }, // 05:15-05:29
  { s: 5 * 60 + 30, e: 5 * 60 + 45, f: [750, 720, 690, 660, 630, 600, 570, 540, 540] }, // 05:30-05:44
  { s: 5 * 60 + 45, e: 6 * 60, f: [765, 735, 705, 675, 645, 615, 585, 555, 540] }, // 05:45-05:59
  { s: 6 * 60, e: 13 * 60 + 30, f: [780, 750, 720, 690, 660, 630, 600, 570, 540] }, // 06:00-13:29
  { s: 13 * 60 + 30, e: 14 * 60, f: [765, 735, 705, 675, 645, 615, 585, 555, 540] }, // 13:30-13:59
  { s: 14 * 60, e: 14 * 60 + 30, f: [750, 720, 690, 660, 630, 600, 570, 540, 540] }, // 14:00-14:29
  { s: 14 * 60 + 30, e: 15 * 60, f: [735, 705, 675, 645, 615, 585, 555, 540, 540] }, // 14:30-14:59
  { s: 15 * 60, e: 15 * 60 + 30, f: [720, 690, 660, 630, 600, 570, 540, 540, 540] }, // 15:00-15:29
  { s: 15 * 60 + 30, e: 16 * 60, f: [705, 675, 645, 615, 585, 555, 540, 540, 540] }, // 15:30-15:59
  { s: 16 * 60, e: 16 * 60 + 30, f: [690, 660, 630, 600, 570, 540, 540, 540, 540] }, // 16:00-16:29
  { s: 16 * 60 + 30, e: 17 * 60, f: [675, 645, 615, 585, 555, 540, 540, 540, 540] }, // 16:30-16:59
];
// Night row 17:00-04:59 (wraps past midnight) = default
const TABLE_2_NIGHT = [660, 630, 600, 570, 540, 540, 540, 540, 540];

// Table 3 — unknown state of acclimatisation (minutes), without FRM.
const TABLE_3 = [660, 630, 600, 570, 540, 540, 540, 540, 540];

// CS FTL.1.205(c) — maximum FDP with in-flight rest (augmented crew), minutes.
// [additionalCrew][restClass] ; restClass 1/2/3.
const INFLIGHT_REST = {
  1: { 1: 960, 2: 900, 3: 840 }, // 1 extra: class1 16:00, class2 15:00, class3 14:00
  2: { 1: 1020, 2: 960, 3: 900 }, // 2 extra: class1 17:00, class2 16:00, class3 15:00
};

// Which Table-2 row (index) applies to a report time; -1 => night row.
export function table2RowIndex(reportMin) {
  const m = ((reportMin % 1440) + 1440) % 1440;
  return TABLE_2.findIndex((r) => m >= r.s && m < r.e);
}

// ---------------------------------------------------------------------------
// Basic maximum daily FDP (before extensions/reductions).
export function baseMaxFDP({ reportMin, acclimatised, sectors }) {
  const col = sectorIndex(sectors);
  if (!acclimatised) return { minutes: TABLE_3[col], source: "Table 3 (unknown state)", col };
  const idx = table2RowIndex(reportMin);
  if (idx >= 0) return { minutes: TABLE_2[idx].f[col], source: "Table 2 (acclimatised)", col };
  return { minutes: TABLE_2_NIGHT[col], source: "Table 2 (acclimatised, 17:00-04:59)", col };
}

// Overlap (minutes) of a period [start, start+dur] with the WOCL, across days.
export function woclEncroachment(startMin, durMin) {
  let overlap = 0;
  const end = startMin + durMin;
  for (let day = 0; day <= Math.ceil(end / 1440); day++) {
    const ws = day * 1440 + WOCL_START;
    const we = day * 1440 + WOCL_END;
    overlap += Math.max(0, Math.min(end, we) - Math.max(startMin, ws));
  }
  return overlap;
}

// ---------------------------------------------------------------------------
// Time zones & state of acclimatisation (ORO.FTL.105 — Table 1).
//
// Offsets are taken from the browser's built-in IANA time-zone database via
// Intl, so DST is handled correctly and no external library is needed.

// UTC offset (minutes, local − UTC) of an IANA zone at a given instant.
export function tzOffsetMinutes(zone, date) {
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const o = {};
    for (const p of dtf.formatToParts(date)) o[p.type] = p.value;
    const asUTC = Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour, +o.minute, +o.second);
    return Math.round((asUTC - date.getTime()) / 60000);
  } catch {
    return null;
  }
}

// Convert wall-clock fields in a zone to the corresponding UTC instant (Date).
export function localToInstant(zone, y, mo, d, hh, mm) {
  const guess = Date.UTC(y, mo - 1, d, hh, mm);
  let off = tzOffsetMinutes(zone, new Date(guess));
  if (off == null) return new Date(guess);
  let instant = guess - off * 60000;
  const off2 = tzOffsetMinutes(zone, new Date(instant)); // refine across DST edges
  if (off2 != null && off2 !== off) instant = guess - off2 * 60000;
  return new Date(instant);
}

// Local clock (minutes past midnight) + offset of a zone at an instant.
export function localClock(zone, date) {
  const off = tzOffsetMinutes(zone, date);
  if (off == null) return null;
  const ld = new Date(date.getTime() + off * 60000);
  return { min: ld.getUTCHours() * 60 + ld.getUTCMinutes(), offsetMin: off };
}

// Fold a raw hour difference into the circadian [−12, +12] range.
export function foldTzDiff(hours) {
  let d = hours % 24;
  if (d > 12) d -= 24;
  if (d < -12) d += 24;
  return d;
}

// Table 1 (ORO.FTL.105) — rows: time difference band; cols: elapsed since
// reporting at reference time. B = acclimatised to departure (home) zone;
// D = acclimatised to local zone where the next duty starts; X = unknown.
const TABLE_1 = [
  ["B", "D", "D", "D", "D"], // < 4h
  ["B", "X", "D", "D", "D"], // ≤ 6h
  ["B", "X", "X", "D", "D"], // ≤ 9h
  ["B", "X", "X", "X", "D"], // ≤ 12h
];
const TABLE_1_ELAPSED = [48, 72, 96, 120]; // hour boundaries between columns

// Determine the state of acclimatisation.
//   timeDiffHours — reference (home) local time vs. local time where the next
//                   duty starts (may be fractional, e.g. +5.5).
//   elapsedMin    — time since reporting at the reference point (home base).
export function acclimatisationState({ timeDiffHours, elapsedMin }) {
  const diff = Math.abs(foldTzDiff(timeDiffHours)); // 0..12
  const h = Math.max(0, elapsedMin) / 60;
  let col = 4;
  for (let i = 0; i < TABLE_1_ELAPSED.length; i++) {
    if (h < TABLE_1_ELAPSED[i]) { col = i; break; }
  }
  let row;
  if (diff < 4) row = 0;
  else if (diff <= 6) row = 1;
  else if (diff <= 9) row = 2;
  else row = 3; // ≤ 12 (and anything folded above 12 lands here)
  const code = TABLE_1[row][col];
  return { code, diff, row, col, elapsedMin: Math.max(0, elapsedMin) };
}

// ---------------------------------------------------------------------------
// Main calculation. Returns max FDP + breakdown + warnings.
export function computeFDP(input) {
  const {
    reportMin,
    acclimatised = true,
    sectors = 1,
    extension = "none", // none | extended | inflightRest | split
    restClass = 1,
    additionalCrew = 1,
    longSector9h = false, // 1 sector > 9h continuous flight, max 2 sectors
    breakMin = 0, // split duty: ground break duration
    splitPrePostMin = 30, // split duty: post/pre-flight duties + travelling (min 30), excluded from the break
    breakStartMin = null, // split duty: clock time the break starts (for WOCL deduction)
    suitableAccommodation = true, // split duty
    standby = "none", // none | airport | home
    standbyDurMin = 0, // home standby: duration until called out
    plannedFdpMin = null, // optional: crew member's planned/actual FDP
    commandersDiscretion = false, // ORO.FTL.205(f) / CS FTL.1.230
    cdCapMin = null, // optional override of the CD margin (else the default max)
  } = input;

  const steps = [];
  const warnings = [];

  const base = baseMaxFDP({ reportMin, acclimatised, sectors });
  let max = base.minutes;
  steps.push({ label: `Base — ${base.source}, ${sectors} sector${sectors > 1 ? "s" : ""}`, minutes: max });

  const enc = woclEncroachment(reportMin, max);

  if (extension === "extended") {
    if (!acclimatised) {
      warnings.push("The +1h extension is not permitted in an unknown state of acclimatisation.");
    } else {
      max += 60;
      steps.push({ label: "Extension without in-flight rest (+1:00)", minutes: 60, delta: true });
      let limit;
      if (enc === 0) limit = 5;
      else if (enc <= 120) limit = 4;
      else limit = 2;
      if (sectors > limit) {
        warnings.push(
          `With a WOCL encroachment of ${fmt(enc)}, an extension allows max ${limit} sectors (currently ${sectors}).`
        );
      }
      warnings.push("Max twice per 7 days; minimum rest before and after +2h (or rest after +4h).");
    }
  } else if (extension === "inflightRest") {
    const b = (INFLIGHT_REST[additionalCrew] || {})[restClass];
    if (!b) {
      warnings.push("Invalid combination of rest class / additional crew.");
    } else {
      max = b + (longSector9h && sectors <= 2 ? 60 : 0);
      steps.length = 0;
      steps.push({
        label: `In-flight rest — class ${restClass}, ${additionalCrew} additional crew member${additionalCrew > 1 ? "s" : ""}`,
        minutes: b,
      });
      if (longSector9h && sectors <= 2)
        steps.push({ label: "1 sector > 9h continuous flight, max 2 sectors (+1:00)", minutes: 60, delta: true });
      if (sectors > 3) warnings.push(`In-flight rest extension: max 3 sectors (currently ${sectors}).`);
    }
  } else if (extension === "split") {
    // CS FTL.1.220 — the basic max FDP may be increased by up to 50% of the break.
    if (breakMin < 180) {
      warnings.push("Split duty requires a ground break of at least 3 consecutive hours (180 min). CS FTL.1.220(a).");
    } else {
      // (b) the break excludes post/pre-flight duties and travelling (min 30 min total).
      const ppf = Math.max(30, splitPrePostMin || 30);
      let grossBreak = breakMin;
      const notes = [];
      if (!suitableAccommodation) {
        // (d) a break ≥ 6h or encroaching the WOCL needs suitable accommodation;
        // (e)(2) without it, time beyond 6h and time in the WOCL do not count.
        if (grossBreak > 360) {
          grossBreak = 360;
          notes.push("capped at 6:00 (no suitable accommodation)");
        }
      }
      let countable = Math.max(0, grossBreak - ppf);
      if (!suitableAccommodation) {
        if (breakStartMin != null) {
          const breakWocl = woclEncroachment(breakStartMin, grossBreak);
          if (breakWocl > 0) {
            countable = Math.max(0, countable - breakWocl);
            notes.push(`−${fmt(breakWocl)} in WOCL`);
          }
        } else {
          warnings.push(
            "Without suitable accommodation, break time in the WOCL (02:00–05:59) does not count — enter the break start time to deduct it. CS FTL.1.220(e)."
          );
        }
      }
      const ext = Math.floor(countable * 0.5);
      max += ext;
      steps.push({
        label: `Split duty — 50% of break (${fmt(breakMin)} − ${fmt(ppf)} pre/post${notes.length ? ", " + notes.join(", ") : ""} → ${fmt(countable)})`,
        minutes: ext,
        delta: true,
      });
      warnings.push("Split duty cannot be combined with in-flight rest. CS FTL.1.220(f).");
    }
  }

  // Standby reduction (home / non-airport standby)
  if (standby === "home" && standbyDurMin > 0) {
    const threshold = extension === "inflightRest" || extension === "split" ? 480 : 360; // 8h / 6h
    const excess = Math.max(0, standbyDurMin - threshold);
    if (excess > 0) {
      max -= excess;
      steps.push({ label: `Home standby > ${fmt(threshold)} — reduction`, minutes: -excess, delta: true });
    }
    if (standbyDurMin > 16 * 60) warnings.push("Home standby may last a maximum of 16 hours.");
    warnings.push("Standby between 23:00–07:00 does not count toward the reduction until you are contacted (not applied here).");
  } else if (standby === "airport") {
    warnings.push("Airport standby counts in full as duty; the FDP counts from the airport reporting time.");
  }

  max = Math.max(0, max);

  // Commander's discretion (ORO.FTL.205(f) / CS FTL.1.230): the commander may
  // extend the FDP for unforeseen circumstances starting at/after reporting.
  // Regulatory cap, measured from the basic ORO.FTL.205(b) FDP: 2h non-augmented,
  // 3h augmented (in-flight rest). A planned +1h extension under (d) already
  // consumes 1h of that envelope, so only 1h of CD remains (GM1 ORO.FTL.205(f)(1)(i),
  // EASA FAQ 47599). A manual cdCapMin may only lower this, never exceed it.
  let cdCapMinutes = 0;
  let cdMaxMinutes = null;
  let cdCapReg = 0;
  if (commandersDiscretion) {
    if (extension === "inflightRest") cdCapReg = 180; // augmented crew
    else if (extension === "extended") cdCapReg = 60; // 1h already used by (d)
    else cdCapReg = 120; // standard / split duty
    cdCapMinutes = cdCapMin != null && cdCapMin > 0 ? Math.min(cdCapMin, cdCapReg) : cdCapReg;
    cdMaxMinutes = max + cdCapMinutes;
    warnings.push(
      "Commander's discretion is a last resort for unforeseen circumstances at/after reporting — not a planning tool; a report to the operator is required."
    );
  }

  // Optional verdict against a planned/actual FDP
  let verdict = null;
  if (plannedFdpMin != null && plannedFdpMin > 0) {
    if (plannedFdpMin <= max) {
      verdict = { state: "ok", plannedFdpMin, margin: max - plannedFdpMin };
    } else if (cdMaxMinutes != null && plannedFdpMin <= cdMaxMinutes) {
      verdict = { state: "cd", plannedFdpMin, overNormal: plannedFdpMin - max, cdCapMinutes };
    } else {
      const limit = cdMaxMinutes != null ? cdMaxMinutes : max;
      verdict = { state: "bad", plannedFdpMin, over: plannedFdpMin - limit, usedCd: cdMaxMinutes != null };
    }
  }

  return {
    baseMinutes: base.minutes,
    baseSource: base.source,
    maxFDPMinutes: max,
    cdCapMinutes,
    cdCapRegMinutes: cdCapReg,
    cdMaxMinutes,
    woclEncroachmentMinutes: enc,
    steps,
    warnings,
    latestOffBlocks: (reportMin + max) % 1440,
    verdict,
  };
}

// ---------------------------------------------------------------------------
// Minimum rest (ORO.FTL.235).
export function minRest({ prevDutyMin, homeBase, commandersDiscretion = false }) {
  const floor = homeBase ? 12 * 60 : 10 * 60;
  const minutes = Math.max(prevDutyMin, floor);
  // Commander's discretion (ORO.FTL.205(f)) may reduce rest to no less than 10h.
  const cdMinutes = commandersDiscretion ? Math.min(minutes, 10 * 60) : null;
  return {
    minutes,
    floor,
    cdMinutes,
    note: homeBase
      ? "Home base: at least as long as the preceding duty, or 12h — whichever is greater."
      : "Away from home base: at least as long as the preceding duty, or 10h — whichever is greater, including an 8h sleep opportunity.",
  };
}

// ---------------------------------------------------------------------------
// Cumulative limits (ORO.FTL.210).
export const CUMULATIVE_LIMITS = {
  duty: [
    { days: 7, limitMin: 60 * 60, label: "Duty — 7 days" },
    { days: 14, limitMin: 110 * 60, label: "Duty — 14 days" },
    { days: 28, limitMin: 190 * 60, label: "Duty — 28 days" },
  ],
  flight: [
    { days: 28, limitMin: 100 * 60, label: "Block hours — 28 days" },
    { days: 365, limitMin: 900 * 60, label: "Block hours — calendar year" },
    { days: 365, limitMin: 1000 * 60, label: "Block hours — 12 months" },
  ],
};

// Sum of a field within a rolling window ending on refDate (ISO 'YYYY-MM-DD').
export function rollingSum(entries, field, days, refDate) {
  const ref = new Date(refDate + "T00:00:00");
  const start = new Date(ref);
  start.setDate(start.getDate() - (days - 1));
  return entries.reduce((sum, e) => {
    const d = new Date(e.date + "T00:00:00");
    if (d >= start && d <= ref) return sum + (Number(e[field]) || 0);
    return sum;
  }, 0);
}

// ---------------------------------------------------------------------------
// Helpers: minutes <-> "HH:MM".
export function fmt(min) {
  if (min == null || isNaN(min)) return "--:--";
  const sign = min < 0 ? "-" : "";
  const m = Math.abs(Math.round(min));
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${sign}${String(h).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

export function parseHHMM(str) {
  if (str == null) return null;
  const s = String(str).trim();
  if (!s) return null;
  // Colon form: H:MM / HH:MM / H:M
  let m = s.match(/^(\d{1,2}):(\d{1,2})$/);
  if (m) return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  // Bare digits (numeric keypad has no colon): 1-2 digits = whole hours,
  // 3-4 digits = last two are minutes (e.g. "920" -> 9:20, "0920" -> 09:20).
  m = s.match(/^(\d{1,4})$/);
  if (m) {
    const d = m[1];
    if (d.length <= 2) return parseInt(d, 10) * 60;
    return parseInt(d.slice(0, -2), 10) * 60 + parseInt(d.slice(-2), 10);
  }
  return null;
}
