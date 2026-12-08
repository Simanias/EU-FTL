# EU-FTL — EASA Flight Time Limitations calculator (PWA)

An offline-first Progressive Web App to calculate EASA FTL under Regulation (EU)
965/2012, Subpart FTL (**ORO.FTL** + **CS-FTL.1**). No build tooling, no backend —
plain HTML/CSS/JS, installable on your device and fully usable offline.

## Features

- **Route & time zones** — enter home base, departure and (optionally) arrival
  as **IATA codes**. The app resolves each airport's time zone from the browser's
  built-in IANA database (DST-correct, offline) and:
  - shows the time difference between the airports,
  - enters the report time in **LT (departure) or UTC** with your choice,
  - auto-determines your **state of acclimatisation** (EASA Table 1 → B/D/X) from
    the time-zone difference and the time elapsed since you reported at home base,
    and feeds the correct local report time into Table 2 (or Table 3 when unknown).
- **FDP** — maximum daily Flight Duty Period, updated **live** as you type:
  - Base (Table 2 acclimatised / Table 3 unknown state)
  - +1h extension without in-flight rest (with WOCL sector-limit warnings)
  - In-flight rest / augmented crew (CS FTL.1.205, class 1–3 × 1/2 additional crew)
  - Split duty (50% of the countable ground break)
  - Preceding standby (airport / home standby with FDP reduction)
  - Commander's discretion (ORO.FTL.205(f)): optional discretionary maximum,
    +2h (+3h augmented), with the +1h-extension interaction handled
  - Latest off-blocks + WOCL encroachment
  - Optional **"planned FDP"** input → three-state verdict:
    **Within limits / Requires commander's discretion / Exceeds**
- **Trip** — build a multi-day sequence of duties on one home base. Each duty is
  a full FDP calculation (route/IATA auto-acclimatisation, sectors, extensions,
  planned FDP), and between consecutive duties the **required vs. available rest**
  is shown (ORO.FTL.235). Acclimatisation evolves across the trip via Table 1
  (measured from the first duty's report). Stored in `localStorage`.
- **Cumulative** — rolling limits (ORO.FTL.210): duty 60/110/190h (7/14/28d) and
  block hours 100h/28d, 900h/calendar year, 1000h/12 months. Duty log in `localStorage`.
- **Rest** — minimum rest (ORO.FTL.235), home base vs. away.
- **Reference** — the full tables, **including Table 1 (state of acclimatisation)**,
  each with the applicable cell highlighted for your current inputs, plus key
  rules + disclaimer.

## Error-reduction UX

- Live recalculation — no "calculate" button to forget, so results are never stale.
- Inline helper text on every field.
- Invalid combinations are blocked (e.g. the +1h extension is disabled in an
  unknown state of acclimatisation).
- A planned-FDP verdict shows immediately whether the duty is within limits.
- The reference tables highlight the exact cell your inputs resolve to.
- The last FDP inputs are remembered between sessions.

## Running

Service workers require `http(s)`, not `file://`. Serve the folder locally:

```bash
cd EU-FTL
python3 -m http.server 8731
```

Then open `http://localhost:8731/` in a real browser (Chrome/Safari) and use
"Add to home screen" to install. It can be hosted on any static host
(GitHub Pages, Netlify, ...): upload the folder unchanged.

## Structure

```
index.html              UI + five tabs (FDP, Trip, Cumulative, Rest, Reference)
css/styles.css          styling (auto light/dark)
js/ftl.js               calculation engine — pure functions, all EASA tables
js/airports.js          IATA -> IANA time-zone table (OpenFlights, ODbL)
js/store.js             localStorage duty log + remembered inputs
js/app.js               UI wiring
manifest.webmanifest    PWA manifest
sw.js                   service worker (cache-first, offline)
icons/                  SVG icons
```

The calculation engine (`js/ftl.js`) imports and tests without a DOM.

## Verification

Table values were verified against the EASA Easy Access Rules (e.g. 06:00/1s=13:00,
05:20/1s=12:15, 18:00/1s=11:00, unknown/5s=09:30, in-flight rest class 1 + 2 extra=17:00).

## ⚠️ Disclaimer

This is a **decision-support aid**, not an official source and not an operational
approval. It contains simplifications (e.g. the 23:00–07:00 standby exception and
cabin-crew in-flight rest minima are not fully modelled). Always verify each
calculation against your operator's approved FTL scheme and OM-A. Use at your own risk.
