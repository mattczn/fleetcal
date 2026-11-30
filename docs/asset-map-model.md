# Asset map — definitive model

Status: **proposed, not built.** Agree this, then I build phase 1 against it.
Written 2026-11-30. Every number is measured from Curzon prod, not assumed.

---

## 1. Sources of truth, ranked

Matt's ranking, each confirmed against the data:

| rank | source | why | measured |
|---|---|---|---|
| 1 | **load event times** (leg `start` / `end`) | maintained, because the calendar is how dispatch works | updated on every reschedule — RXO 24752186's delivery leg moved Dec 1 → Nov 30 and the row followed |
| 2 | **POD upload** | dispatch cannot invoice without it, so it is kept up for reasons of its own | **97%** of loads with legs ended Sep-Nov have one |
| 3 | **driver-reported trailer** | improving, and the point of the driver-app push | present on 43% of relay handoffs today |
| 4 | **trailer GPS** | sparse — verification only, never primary | median fix 3.5h, only 12/30 under 2h |
| ✗ | stop appointment times | **go stale on reschedule** | RXO's delivery stop still reads Nov 24 10:00 after the leg moved to Nov 30 |
| ✗ | leg `status` | not operated by drivers | 2 of 2,050 legs sit at `picked_up` |

Rules below use 1-3. GPS only ever confirms or disputes. Appointments and leg status
are read for display, never for inference.

---

## 2. The binding rule

> **A trailer reported on any leg binds to the LOAD, and stays bound across every
> event in the calendar until that load is delivered. It moves truck to truck; the
> load does not change.**

- One report anywhere on the load covers the whole load. 43 relay loads name a
  trailer on some legs and leave others blank — binding at load level fills those in.
- Consistency check passed: of 231 relay loads since September, **zero** name
  different trailers on different legs. The trailer genuinely belongs to the load.
- A binding **ends** at the earlier of: POD uploaded, `billing_status` past `pending`,
  or a **new binding of the same trailer to a different load**.
- That last clause is load-bearing. 48 of 526 consecutive load-pairs on a trailer
  (**9%**) overlap on schedule alone — the trailer would hold two loads at once. You
  cannot load a trailer that is already loaded, so the newer binding supersedes.

---

## 3. Custody — which truck has it

Custody is **derived from the binding**, not inferred separately:

    trailer -> bound load -> that load's current leg -> that leg's truck

- Current leg = the leg whose window contains now; else the most recently ended leg.
- Between legs (now in the gap) the trailer is **on no truck** — staged. 591 relay
  handoffs since Oct 1, median gap **11 hours**, 23% over a day, max 169h.
- Placeholders (`Unassigned`, `P-SWAP`) are not trucks and never hold a trailer.
- A trailer with no bound load falls back to GPS co-location (§5), else `unknown`.

---

## 4. Cargo — loaded or empty

    loaded   <- the bound load's first leg has started
    empty    <- POD uploaded, OR billing_status past pending
             <- OR the trailer is rebound to a new load
    NEVER    <- because a scheduled delivery time passed

Why POD and not the schedule: PODs arrive **before** the scheduled leg end 32% of the
time (median +1.0h), so the two disagree in both directions. POD means it actually
came off. A passed schedule means only that it was supposed to.

| state | rule |
|---|---|
| `empty` | no bound load, or the bound load delivered |
| `loaded_rolling` | bound load in progress, now inside a leg window |
| `loaded_staged` | bound load in progress, now between legs — freight sitting, no truck |
| `loaded_overdue` | **delivery leg has passed, no POD, no billing movement** |
| `unknown` | no binding and no usable GPS |

`loaded_overdue` is RXO 24752186: picked up Nov 23, staged at SLC Yard since Nov 24,
delivery missed twice, three rate-cons reissued, no POD. Dwell counts from the **first**
missed delivery, not the latest reschedule, or a load rescheduled three times resets
its own clock and looks fresh.

---

## 5. Verification — GPS and human confirmation

GPS never creates a pairing. It can only agree, dispute, or stay silent.

| flag | rule |
|---|---|
| `confirmed` | a human confirmation — outranks everything, until superseded |
| `gps_agrees` | fix ≤2h puts the trailer ≤150m from the derived truck, or at the staging yard |
| `misplaced` | fix ≤2h puts it >2km from where the binding says it is |
| `gps_quiet` | no fix under 48h — derivation stands unverified |

Thresholds: agreeing observations cluster at p25 = 25m with a valley from 100m to
5km, so 150m covers a tractor nose-to-tail plus GPS error. Of staged loads with both
a named trailer and a fix during the gap (only 17 — the thinness is the story), 59%
sat within 200m of where the binding said; the worst two were 571km away. **n=17, so
treat `misplaced` as provisional and revisit as reporting improves.**

Inside a known yard (400m) co-location proves nothing — 9 trailers sit at SLC Yard
with 2-3 trucks inside 60m — so GPS there confirms *location*, never *custody*.

---

## 6. What the asset map shows

Every trailer row answers three things: **which load, loaded or empty, how sure.**

    ▸ SLC Yard
      LOADED, OVERDUE    1   RXO 24752186  Las Vegas -> SLC   6d   trailer UNRECORDED
      LOADED, STAGED     3   next collection 12:00, 20:00, 12:00
      APPARENTLY EMPTY   7   >=4 hold unrecorded freight -> at most 3 free

**The cross-check.** A trailer looks empty when no load binds it, but 57% of staged
handoffs name no trailer — so some "empty" trailers are full. Both halves are known
per yard, so the view never prints a bare "7 available": it prints *7 unaccounted, at
least 4 loaded, at most 3 free*. The gap closes itself as reporting improves, which
makes the unrecorded queue the honest scoreboard for the driver-app push.

**Staging location comes from the relay stop**, not GPS — so the yard view works at
full coverage even with zero trailer reporting. We always know a load is staged and
where; we may not know which box it is in. Since Oct 1: 456 staging events at SLC
Yard (**peak 13 at once**, Nov 26), 18 and 31 at the two Vegas relays.

---

## 7. Expectation vs observation

The binding gives an **expectation**: if CT-2030 runs leg 2 of load 39320893 from Las
Vegas to SLC, the bound trailer is expected to travel with CT-2030 over that window.
GPS is the **observation**. Phase 1 is the machinery that forms the expectation,
collects the observation, and reconciles them.

### The confidence ladder

| level | expectation | observation | shown as |
|---|---|---|---|
| `confirmed` | — | — | a human said so; outranks everything until superseded |
| `verified` | binding names a truck | fix ≤2h within 150m of it, or at the staging yard | solid |
| `expected` | binding names a truck | no fix under 48h | solid outline, unverified |
| `contested` | binding names a truck | fix ≤2h puts it >2km away | **flagged — needs a look** |
| `inferred` | no binding | fix ≤2h, nearest truck ≤150m, 2nd-nearest ≥5× | the Denver case |
| `unknown` | no binding | nothing usable | honest blank |

`contested` is the one that earns its keep: it is the only automatic way a wrong or
stale driver report ever surfaces.

---

## 8. Phase 1 build plan

### A. Migration first (lands and deploys before any API that reads it)

`trailer_pairing_confirmation` — `org_id, trailer_id, truck_id (nullable), load_id
(nullable), confirmed_by, confirmed_at, note`. Nullable `truck_id` = "confirmed
sitting, on no truck". The only stored state; everything else is derived per request.

### B. Derivation — `GET /v1/asset-map`

One endpoint, one response, computed server-side so web and any future mobile view
cannot drift. Inputs are all existing: `events` + `loads` (bindings, leg windows),
`load_documents` (POD), `trailer_location_samples` (dwell, 28d), `saved_locations`
(yards), Motive asset + vehicle locations (live fixes).

Pure functions in `packages/types` so they are testable without a server:
`bindTrailersToLoads()`, `custodyFor()`, `cargoFor()`, `reconcile()`.

Returns per trailer: bound load, custody truck, cargo state, confidence, position,
dwell, staging yard. Plus the unrecorded-freight queue and per-yard rollups.

### C. Surfaces, in build order

1. **Yard planning view** — the primary surface. Per yard: `LOADED OVERDUE`,
   `LOADED STAGED`, `APPARENTLY EMPTY` with the unaccounted/at-most-free cross-check.
2. **Unrecorded-freight queue** — staged loads with no bound trailer, by dwell. The
   scoreboard for the driver-app push.
3. **Map** — trucks as their coloured icons, trailers distinct; cargo by fill,
   confidence by outline.
4. **Confirm / correct** — one click writes a confirmation and outranks inference.

### D. Calendar linkage

No syncing — both read the same `events`. A `loaded_overdue` marker on the calendar
leg, and a link from each yard row to its load.

### Verification plan

Clerk walls every page, so: `tsc` + `next build` + the react-hooks lint, and the
derivation **backtested as a script against prod** the way every number in this doc
was produced — bindings, custody and cargo replayed over the last 28 days and
compared against PODs and GPS. Browser rendering stays unverified and I will say so.

---

## 9. Explicitly deferred

- **Local quick-turn loads.** 1,423 single-leg loads since Sep 1, only **19%** naming
  a trailer, and 86 consecutive single-leg pairs starting within 6h of the last
  ending. The binding still applies, but supersession has to fire fast and often
  does not, so a stale binding can show a trailer as loaded with a load it already
  finished. Phase 1 marks single-leg bindings past their leg end with no POD as
  needing confirmation rather than pretending to know.
- "Moving together consistently" over the 28-day history — a second inference layer.
- Per-asset location history beyond dwell.
- Automatic alerting. Phase 1 shows state; it does not page anyone.

---

## 10. Known limits

- **Most rows rest on the binding, verified by nothing** — trailer GPS is too sparse
  to check them. The argument for both the confirm button and the driver-app push.
- **Cargo is only as good as the binding.** A trailer nobody reported looks empty;
  the per-yard cross-check bounds that error without removing it.
- **Stop appointments go stale on reschedule** (RXO's is 6 days out of date). Display
  as the customer's original ask, never current truth — and worth fixing separately,
  since it likely misleads elsewhere.
- **9% schedule overlap** is resolved by supersession, but an overlap that is really a
  mis-report stays invisible until GPS or a human contradicts it.
- **`contested` rests on n=17.** Treat the 2km threshold as provisional.
