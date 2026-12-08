// store.js — persistent storage of the duty/flight log for cumulative limits.
// Works fully offline via localStorage. No backend.

const KEY = "eu-ftl-duty-log-v1";

export function loadLog() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function saveLog(entries) {
  try {
    localStorage.setItem(KEY, JSON.stringify(entries));
  } catch {
    // storage full / blocked — fail silently, UI keeps working
  }
}

export function addEntry(entry) {
  const entries = loadLog();
  entries.push({ id: crypto.randomUUID(), ...entry });
  entries.sort((a, b) => (a.date < b.date ? 1 : -1)); // newest first
  saveLog(entries);
  return entries;
}

export function removeEntry(id) {
  const entries = loadLog().filter((e) => e.id !== id);
  saveLog(entries);
  return entries;
}

export function clearAll() {
  saveLog([]);
  return [];
}

// Remember the last FDP form inputs so reopening keeps context (fewer re-entry errors).
const FDP_KEY = "eu-ftl-fdp-inputs-v1";
export function loadFdpInputs() {
  try {
    return JSON.parse(localStorage.getItem(FDP_KEY)) || null;
  } catch {
    return null;
  }
}
export function saveFdpInputs(obj) {
  try {
    localStorage.setItem(FDP_KEY, JSON.stringify(obj));
  } catch {
    /* ignore */
  }
}

// Trip — a sequence of duties (with rest between) for a multi-day roster.
const TRIP_KEY = "eu-ftl-trip-v1";
export function loadTrip() {
  try {
    const t = JSON.parse(localStorage.getItem(TRIP_KEY));
    if (t && Array.isArray(t.duties))
      return {
        home: t.home || "",
        mode: t.mode || "LT",
        // Pre-flight / sign-on depends on the departure location. Back-compat:
        // an older single preMin seeds both values.
        preHomeMin: t.preHomeMin != null ? t.preHomeMin : t.preMin != null ? t.preMin : 75,
        preOutMin: t.preOutMin != null ? t.preOutMin : t.preMin != null ? t.preMin : 60,
        postMin: t.postMin != null ? t.postMin : 30,
        duties: t.duties,
      };
  } catch {
    /* ignore */
  }
  return { home: "", mode: "LT", preHomeMin: 75, preOutMin: 60, postMin: 30, duties: [] };
}
export function saveTrip(trip) {
  try {
    localStorage.setItem(TRIP_KEY, JSON.stringify(trip));
  } catch {
    /* ignore */
  }
}
export function addDuty(duty) {
  const trip = loadTrip();
  trip.duties.push({ id: crypto.randomUUID(), ...duty });
  saveTrip(trip);
  return trip;
}
export function removeDuty(id) {
  const trip = loadTrip();
  trip.duties = trip.duties.filter((d) => d.id !== id);
  saveTrip(trip);
  return trip;
}
export function updateDuty(id, fields) {
  const trip = loadTrip();
  trip.duties = trip.duties.map((d) => (d.id === id ? { id, ...fields } : d));
  saveTrip(trip);
  return trip;
}
export function clearTrip() {
  const trip = loadTrip();
  saveTrip({ home: trip.home, mode: trip.mode, preHomeMin: trip.preHomeMin, preOutMin: trip.preOutMin, postMin: trip.postMin, duties: [] });
}

// Saved trips — a named library of trip snapshots, separate from the working trip.
const TRIPS_KEY = "eu-ftl-trips-v1";
export function loadTrips() {
  try {
    const a = JSON.parse(localStorage.getItem(TRIPS_KEY));
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
}
export function saveTrips(list) {
  try {
    localStorage.setItem(TRIPS_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}
// Snapshot the current working trip under a name. A matching name is overwritten.
export function saveNamedTrip(name) {
  const list = loadTrips();
  const snapshot = JSON.parse(JSON.stringify(loadTrip()));
  const savedAt = new Date().toISOString();
  const existing = list.find((t) => t.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    existing.trip = snapshot;
    existing.savedAt = savedAt;
  } else {
    list.push({ id: crypto.randomUUID(), name, savedAt, trip: snapshot });
  }
  list.sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1)); // most recent first
  saveTrips(list);
  return list;
}
// Make a saved trip the working trip (deep copy so later edits don't mutate it).
export function loadNamedTrip(id) {
  const t = loadTrips().find((x) => x.id === id);
  if (!t) return null;
  const trip = JSON.parse(JSON.stringify(t.trip));
  saveTrip(trip);
  return trip;
}
export function deleteNamedTrip(id) {
  const list = loadTrips().filter((x) => x.id !== id);
  saveTrips(list);
  return list;
}
