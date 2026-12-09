/**
 * Driver-app HTTP client for the Railway API. Pulls the Supabase access
 * token off the current session for every request and sends it as a
 * Bearer header — the API's `driverAuth` middleware verifies it and
 * resolves to the driver's row.
 *
 * All endpoints under /v1/driver/* are scoped to that one driver, so the
 * client doesn't need to send orgId / driverId — they come from the JWT
 * claims server-side.
 */
import { supabase } from "@/lib/supabase";

const BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? "";

export class ApiError extends Error {
  constructor(public status: number, public detail?: unknown) {
    const tail = typeof detail === "string"
      ? detail
      : detail
        ? JSON.stringify(detail)
        : "";
    super(`api ${status}${tail ? ` — ${tail.slice(0, 300)}` : ""}`);
  }
}

/**
 * The message to actually put in front of a driver.
 *
 * ApiError.message is deliberately diagnostic — status code plus the
 * raw JSON body — which is right for a console and badly wrong for an
 * Alert. Validation failures from this API carry prose written for the
 * driver in `errors[]`; everything else gets the caller's fallback,
 * because a driver can do nothing useful with "insert_failed".
 */
export function userFacingError(err: unknown, fallback = "Please try again."): string {
  if (err instanceof ApiError && err.detail && typeof err.detail === "object") {
    const d = err.detail as { errors?: unknown; detail?: unknown };
    if (Array.isArray(d.errors)) {
      const messages = d.errors.filter((m): m is string => typeof m === "string" && m.length > 0);
      if (messages.length > 0) return messages.join("\n");
    }
    // `detail` is usually an internal message (a Postgres error, say),
    // so only surface it when it reads like a sentence rather than a
    // stack trace or a bare error code.
    if (typeof d.detail === "string" && /^[A-Z].*[.!?]$/.test(d.detail.trim())) {
      return d.detail.trim();
    }
  }
  // Network failures surface as plain Errors and their messages are
  // usually intelligible ("Network request failed").
  if (err instanceof Error && !(err instanceof ApiError) && err.message) {
    return err.message;
  }
  return fallback;
}

/**
 * True when a failed request is worth retrying later: it never got an
 * answer (no signal, timeout), or the server said "not now" (5xx, 408,
 * 429). A 4xx like 403 (load reassigned) or 400 (bad file) will fail
 * the same way every time, so retrying it just hides the problem.
 */
export function isRetryableError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status >= 500 || err.status === 408 || err.status === 429;
  }
  return true;
}

export class TimeoutError extends Error {
  constructor(seconds: number) {
    super(`Request timed out after ${seconds}s. Check your signal and try again.`);
  }
}

// How long to wait for the server before giving up. Uploads get much
// longer: a 3 MB file on one bar of LTE can legitimately take minutes.
// Without any limit, a stalled request on weak signal left the driver
// staring at "Uploading…" indefinitely.
const JSON_TIMEOUT_MS   = 30_000;
const UPLOAD_TIMEOUT_MS = 180_000;

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) throw new TimeoutError(Math.round(timeoutMs / 1000));
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function getToken(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

async function req<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  init?: { isFormData?: boolean },
): Promise<T> {
  if (!BASE_URL) {
    throw new Error("EXPO_PUBLIC_API_URL not configured (apps/driver/.env.local)");
  }
  let payload: BodyInit | undefined;
  const baseHeaders: Record<string, string> = {};
  if (init?.isFormData) {
    payload = body as BodyInit;
  } else if (body !== undefined) {
    baseHeaders["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const send = (token: string | null) => fetchWithTimeout(`${BASE_URL}${path}`, {
    method,
    headers: { ...baseHeaders, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: payload,
  }, init?.isFormData ? UPLOAD_TIMEOUT_MS : JSON_TIMEOUT_MS);

  const token = await getToken();
  let res = await send(token);
  // A 401 usually means the access token went stale while the app was
  // backgrounded (Android can suspend the auto-refresh timer, and a
  // skewed phone clock makes supabase-js think an expired token is
  // still good). Force one refresh and retry before giving up.
  if (res.status === 401 && token) {
    const { data, error } = await supabase.auth.refreshSession();
    const fresh = data.session?.access_token ?? null;
    if (!error && fresh && fresh !== token) res = await send(fresh);
  }
  if (!res.ok) {
    let detail: unknown;
    const text = await res.text();
    try { detail = JSON.parse(text); } catch { detail = text; }
    throw new ApiError(res.status, detail);
  }
  // 204 / no body — return undefined cast to T (callers handle this)
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("application/json")) return (await res.json()) as T;
  return (await res.text()) as T;
}

// ── HOS duty tracking ──────────────────────────────────────────────────

export interface HosCurrentShift {
  id:               string;
  startedAt:        string;
  classification:   "local" | "otr";
  elapsedSeconds:   number;
  remainingSeconds: number;
  windowExpiresAt:  string | null;
  /** Past the 14-hour window. Nearly always a missed clock-out rather
   *  than a genuine 19-hour shift, so the card switches to a correction
   *  prompt when this is true. */
  windowExpired:    boolean;
}

export interface HosLastShift {
  id:            string;
  startedAt:     string;
  endedAt:       string | null;
  onDutySeconds: number | null;
  autoClosed:    boolean;
  needsReview:   boolean;
}

export interface HosRest {
  restSeconds: number;
  satisfied:   boolean;
  /** When 10 consecutive hours off will have elapsed. */
  clearAt:     string;
}

export interface HosDutyOptions {
  /** End of the 14-hour window currently in force. Null when a full
   *  10-hour break has already reset it. */
  windowEndsAt: string | null;
  /** The driver could go back on duty right now and still be inside
   *  that window — i.e. they are NOT stuck waiting out the reset. */
  canResumeWithinWindow: boolean;
  /** When 10 consecutive hours off will be complete. */
  resetCompleteAt: string | null;
  fullyRested: boolean;
}

export interface HosStatusResponse {
  /** False when HOS is switched off for this driver — the card hides
   *  entirely rather than rendering an empty shell. */
  enabled:  boolean;
  status?:  "on_duty" | "off_duty";
  stale?:   boolean;
  onDutySecondsToday?: number;
  currentShift?: HosCurrentShift | null;
  lastShift?:    HosLastShift | null;
  rest?:         HosRest | null;
  options?:      HosDutyOptions;
  /** Start of the active 14-hour window. Differs from the open shift's
   *  start whenever the driver took a break shorter than 10 hours. */
  dutyPeriodStart?: string | null;
  /** Clock-in only: the tap matched an already-open shift. */
  alreadyOpen?:  boolean;
  /** Clock-in only: a forgotten shift was auto-closed to make room.
   *  Non-null means the driver should be asked when they really
   *  finished. */
  autoClosedShiftId?: string | null;
}

// ── Driver identity ────────────────────────────────────────────────────

export interface DriverMeResponse {
  driverId:        number;
  orgId:           string;
  name:            string;
  firstName?:      string;
  lastName?:       string;
  phone:           string;
  email?:          string;
  address?:        string;
  licenseNumber?:  string;
  licenseState?:   string;
  licenseExp?:     string;
  medicalCardExp?: string;
  dob?:            string;
  notes?:          string;
}

export interface DriverProfileUpdate {
  firstName?:      string | null;
  lastName?:       string | null;
  phone?:          string | null;
  email?:          string | null;
  address?:        string | null;
  licenseNumber?:  string | null;
  licenseState?:   string | null;
  licenseExp?:     string | null;
  medicalCardExp?: string | null;
  dob?:            string | null;
}

export const railway = {
  // Identity
  me() { return req<DriverMeResponse>("GET", "/v1/driver/me"); },
  updateMe(body: DriverProfileUpdate) {
    return req<{ ok: true }>("PATCH", "/v1/driver/me", body);
  },

  // Driver documents (self)
  listMyDocuments() {
    return req<{ documents: import("@fleetcal/types").DriverDocument[] }>(
      "GET", "/v1/driver/documents",
    );
  },
  uploadMyDocument(form: FormData) {
    return req<{ document: import("@fleetcal/types").DriverDocument }>(
      "POST", "/v1/driver/documents", form, { isFormData: true },
    );
  },
  deleteMyDocument(id: string) {
    return req<{ ok: true }>("DELETE", `/v1/driver/documents/${id}`);
  },

  // Mark all informational notifications (assigned, reassigned_away)
  // as viewed. Called when the driver opens the bell so the red badge
  // clears for pings they've now seen. Action-required pings (confirm,
  // upload_pod) are left pending — those clear when the driver does
  // the actual action.
  markNotificationsViewed() {
    return req<{ ok: true }>("POST", "/v1/driver/notifications/mark-viewed");
  },

  /** Report current OS-level permission state to the API so dispatch
   *  can see whether the driver can actually receive pushes / has GPS
   *  consent. Pass undefined for any field that isn't supported on the
   *  current platform (e.g. notifications on web). */
  reportPermissions(body: {
    notifications?: "granted" | "denied" | "undetermined" | null;
    location?:      "granted" | "denied" | "undetermined" | null;
  }) {
    return req<{ ok: true }>("POST", "/v1/driver/permissions", body);
  },

  // Register/refresh this device's Expo push token. Goes through Railway
  // (service-role) instead of a direct Supabase upsert, which the
  // 2026-06-11 RLS lockdown broke for the driver's OTP-auth'd client.
  registerPushToken(body: { token: string; platform: "ios" | "android" }) {
    return req<{ ok: true }>("POST", "/v1/driver/push-token", body);
  },

  // Notifications inbox — every push the driver has been sent in the
  // last 48h (default). Includes acknowledgement state so the UI can
  // distinguish "still pending action" from "done."
  listMyNotifications(opts?: { hours?: number; limit?: number }) {
    const qs = new URLSearchParams();
    if (opts?.hours != null) qs.set("hours", String(opts.hours));
    if (opts?.limit != null) qs.set("limit", String(opts.limit));
    const q = qs.toString();
    return req<{
      notifications: {
        id:             string;
        eventId:        string;
        loadId:         string | null;
        loadNum:        string | null;
        loadTitle:      string | null;
        kind:           string;
        sentAt:         string;
        sentByName:     string;
        acknowledgedAt: string | null;
      }[];
    }>("GET", `/v1/driver/notifications${q ? `?${q}` : ""}`);
  },

  // Loads. Each entry is ONE leg (event) assigned to this driver — an
  // N-leg relay surfaces as up to N separate entries, each carrying
  // relayRole ('pickup' | 'transfer' | 'delivery'), legIndex/legCount,
  // and the FULL merged stop list (slice with lib/relayLegs.ts).
  listLoads(query?: { from?: string; to?: string }) {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(query ?? {}).filter(([, v]) => v != null)) as Record<string, string>,
    ).toString();
    return req<{ loads: unknown[] }>("GET", `/v1/driver/loads${qs ? `?${qs}` : ""}`);
  },
  getLoad(id: string) { return req<{ load: unknown }>("GET", `/v1/driver/loads/${id}`); },
  updateLoad(id: string, body: { status?: string; trailerId?: number | null }) {
    return req<{ ok: true }>("PATCH", `/v1/driver/loads/${id}`, body);
  },
  /**
   * Driver taps Confirm on an assigned load. Idempotent — calling it on
   * an already-confirmed load just returns the existing timestamp.
   */
  confirmLoad(id: string) {
    return req<{ ok: true; confirmedAt: string }>("POST", `/v1/driver/loads/${id}/confirm`);
  },

  // Stops
  checkInStop(stopId: string, body: { lat: number; lng: number; distanceMi?: number }) {
    return req<{ ok: true }>("POST", `/v1/driver/stops/${stopId}/check-in`, body);
  },
  checkOutStop(stopId: string) {
    return req<{ ok: true }>("POST", `/v1/driver/stops/${stopId}/check-out`);
  },

  /** Truck location for a specific load (returns 404 when no ELD bound).
   *  Pass `{ force: true }` to bypass the API's per-org Motive cache
   *  and trigger a fresh fetch from Motive — used by the manual
   *  refresh button on the AssignedTruckCard. */
  getTruckLocation(loadId: string, opts?: { force?: boolean }) {
    const q = opts?.force ? "?force=true" : "";
    return req<{ lat: number; lon: number; locatedAt: string; description: string; color: string | null }>(
      "GET",
      `/v1/driver/loads/${loadId}/truck-location${q}`,
    );
  },

  /** Relay handoff: the dropping driver pins the actual trailer-drop
   *  location with their phone GPS. The NEXT leg's driver then reads
   *  it back via partnerTrailerDropoff* on the load detail (that
   *  mirror always carries the PREVIOUS leg's pin). Allowed on any
   *  non-final leg — relay_role 'pickup' OR 'transfer'; the endpoint
   *  rejects with 400 only for final (delivery) legs and non-relay
   *  events. */
  saveTrailerDropoff(eventId: string, body: { lat: number; lng: number }) {
    return req<{ trailerDropoffLat: number; trailerDropoffLng: number; trailerDropoffAt: string }>(
      "POST",
      `/v1/driver/events/${eventId}/trailer-dropoff`,
      body,
    );
  },

  // Documents. relay_handoff docs carry `handoffIndex` (0-based handoff
  // ordinal; null = legacy photo shown on every handoff). Upload accepts
  // a matching multipart `handoffIndex` field — append it to the
  // FormData (see uploadRelayHandoffPhoto) to key a photo to one
  // exchange point on an N-leg relay.
  listDocuments(loadId: string) {
    return req<{ documents: unknown[] }>("GET", `/v1/driver/loads/${loadId}/documents`);
  },
  uploadDocument(loadId: string, form: FormData) {
    return req<{ document: unknown }>("POST", `/v1/driver/loads/${loadId}/documents`, form, { isFormData: true });
  },
  /** Delete a LOAD-attached document. The matching profile-document
   *  delete is `deleteMyDocument` above (DELETE /v1/driver/documents/:id).
   *  The two paths used to collide — keep them distinct. */
  deleteDocument(id: string) {
    return req<{ ok: true }>("DELETE", `/v1/driver/loads/documents/${id}`);
  },
  /** Re-categorize a document's kind. Kind-only by design — filename
   *  stays auto-generated server-side. Server restricts the kind to
   *  the org's driver-allowed list (and hard-blocks rate_con/invoice
   *  even if mis-allowed). */
  updateDocumentKind(id: string, kind: string) {
    return req<{ document: unknown }>("PATCH", `/v1/driver/loads/documents/${id}`, { kind });
  },
  getDocumentUrl(id: string) {
    return req<{ url: string }>("GET", `/v1/driver/loads/documents/${id}/url`);
  },

  // Org settings + assets + trailers
  getOrgSettings() {
    return req<{
      settings: {
        showDriverPay:     boolean;
        timezone:          string | null;
        /** Kinds the driver app may show + accept on upload. Resolved
         *  server-side from org_settings.document_types (enabled AND
         *  driver_visible) with a legacy fallback. */
        driverUploadKinds: string[];
        /** Org module flags (MVP defaults merged server-side). Gates the
         *  Report tab / inspections / compliance per org. */
        modules:           import("@fleetcal/types").OrgModuleFlags | null;
        /** Curzon-only Truck History module — gates "View truck history" +
         *  "Post-Trip Inspection" surfaces. */
        truckHistoryEnabled?: boolean;
      };
    }>("GET", "/v1/driver/org-settings");
  },
  getScorecard() {
    return req<import("@fleetcal/types").DriverScorecardResponse>("GET", "/v1/driver/scorecard");
  },

  /** Safety alerts this driver has been notified about — inbox for
   *  the /safety screens. Message body is included; the app decides
   *  whether to render it based on the surface (list hides, detail
   *  shows). */
  /** This driver's own 30-day safety score. Fleet-median anchored
   *  (median = 80) so the number matches what dispatch sees. Never
   *  exposes other drivers' scores. */
  getSafetyScore() {
    return req<{
      safetyScore:     number | null;
      prevSafetyScore: number | null;
      totalEvents:     number;
      moderateEvents:  number;
      severeEvents:    number;
      milesDriven:     number;
      flagged:         boolean;
      days:            number;
      fromDate:        string;
      toDate:          string;
    }>("GET", "/v1/driver/safety-score");
  },
  listSafetyAlerts() {
    return req<{
      alerts: {
        id:               number;
        event_type:       string;
        event_time:       string;
        intensity:        string | null;
        location_label:   string | null;
        truck_name:       string | null;
        truck_unit:       string | null;
        notified_at:      string;
        notified_message: string | null;
        severity_level:    'low' | 'moderate' | 'severe';
        severity_score:    number;
        severity_display:  string;
        severity_metric:   string;
        severity_inverted: boolean;
        dispute_status:      'none' | 'pending' | 'accepted' | 'rejected';
        disputed_at:         string | null;
        dispute_reason:      string | null;
        dispute_reviewed_at: string | null;
        dispute_resolution:  string | null;
      }[];
    }>("GET", "/v1/driver/safety-alerts");
  },
  /** File a dispute on a safety alert. Reason is required.
   *  Idempotent-ish: 409 if this driver already disputed the same
   *  alert or dispatch already reviewed it. */
  disputeSafetyAlert(id: number, reason: string) {
    return req<{ ok: true; event: { id: number; dispute_status: string; disputed_at: string; dispute_reason: string } }>(
      "POST", `/v1/driver/safety-alerts/${id}/dispute`, { reason },
    );
  },
  // ── HOS duty tracking ──────────────────────────────────────────────
  // Cycle totals (70/8) are deliberately NOT in this payload — they're
  // only as reliable as a full week of clean clock-ins, so they live on
  // the dispatch board where they can be sanity-checked. The driver
  // sees today.
  hosStatus() {
    return req<HosStatusResponse>("GET", "/v1/driver/hos/status");
  },
  /** Location is best-effort; omit it rather than blocking a clock-in
   *  when GPS is unavailable. `occurredAt` backdates the shift start
   *  for a driver who began work before reaching their phone — server
   *  bounds it to 36 hours and rejects future times. */
  hosClockIn(body: { latitude?: number; longitude?: number; occurredAt?: string } = {}) {
    return req<HosStatusResponse>("POST", "/v1/driver/hos/clock-in", body);
  },
  hosClockOut(body: { latitude?: number; longitude?: number; occurredAt?: string } = {}) {
    return req<HosStatusResponse>("POST", "/v1/driver/hos/clock-out", body);
  },
  /** Correct a shift's start, end, or both. Server validates the
   *  resulting pair (end after start, neither in the future, within
   *  36 hours) and rejects rather than storing an inverted shift. */
  hosCorrectShift(
    shiftId: string,
    times: { startedAt?: string; endedAt?: string },
    note?: string,
  ) {
    return req<HosStatusResponse>(
      "POST", `/v1/driver/hos/shifts/${shiftId}/correct`, { ...times, note },
    );
  },

  listAssets() {
    return req<{
      assets: { id: number; name: string; unit?: string; truck?: string; color: string; type: string; mudflapCardLast4?: string }[];
    }>("GET", "/v1/driver/assets");
  },
  suggestedAsset() {
    return req<{ assetId: number | null; source: "event" | "preference" | null }>(
      "GET",
      "/v1/driver/suggested-asset",
    );
  },
  listTrailers() {
    return req<{ trailers: { id: number; name: string; trailerNumber?: string; category: string }[] }>(
      "GET",
      "/v1/driver/trailers",
    );
  },

  // Fuel reports
  submitFuelReport(body: {
    assetId:        number;
    state:          string;        // 2-letter US abbr
    dieselGallons:  number;
    defGallons?:    number;
    odometer?:      number;
    reportedAt?:    string;
    latitude?:      number;
    longitude?:     number;
  }) {
    return req<{ fuelReport: import("@fleetcal/types").FuelReport }>(
      "POST",
      "/v1/driver/fuel-reports",
      body,
    );
  },
  uploadFuelReceipt(reportId: string, form: FormData) {
    return req<{ photo: { id: string; file_name: string; mime_type: string | null; size_bytes: number | null; uploaded_at: string } }>(
      "POST",
      `/v1/driver/fuel-reports/${reportId}/photos`,
      form,
      { isFormData: true },
    );
  },
  listFuelReports(limit = 20) {
    return req<{ fuelReports: import("@fleetcal/types").FuelReport[] }>(
      "GET",
      `/v1/driver/fuel-reports?limit=${limit}`,
    );
  },

  // Maintenance reports
  submitMaintenanceReport(body: {
    assetId?:    number;
    trailerId?:  number;
    description: string;
    reportedAt?: string;
    latitude?:   number;
    longitude?:  number;
    state?:      string;
    /** Set when this report is spawned from a failed inspection item
     *  (step 3 of the pre/post-trip flow). */
    source?:             "inspection";
    inspectionReportId?: string;
    inspectionItemId?:   string;
  }) {
    return req<{ report: import("@fleetcal/types").MaintenanceReport }>(
      "POST",
      "/v1/driver/maintenance-reports",
      body,
    );
  },
  uploadMaintenancePhoto(reportId: string, form: FormData) {
    return req<{ photo: { id: string; file_name: string; mime_type: string | null; size_bytes: number | null; uploaded_at: string } }>(
      "POST",
      `/v1/driver/maintenance-reports/${reportId}/photos`,
      form,
      { isFormData: true },
    );
  },
  listMyMaintenanceReports(limit = 20) {
    return req<{ reports: import("@fleetcal/types").MaintenanceReport[] }>(
      "GET",
      `/v1/driver/maintenance-reports/mine?limit=${limit}`,
    );
  },
  listMaintenanceHistory(target: { assetId?: number; trailerId?: number }, limit = 10) {
    const qs = new URLSearchParams();
    if (target.assetId   != null) qs.set("assetId",   String(target.assetId));
    if (target.trailerId != null) qs.set("trailerId", String(target.trailerId));
    qs.set("limit", String(limit));
    return req<{ reports: import("@fleetcal/types").MaintenanceReport[] }>(
      "GET",
      `/v1/driver/maintenance-reports/history?${qs.toString()}`,
    );
  },
  getNotificationPrefs() {
    return req<{ prefs: Record<string, boolean> }>("GET", `/v1/driver/notification-prefs`);
  },
  setNotificationPref(ruleKey: string, enabled: boolean | null) {
    return req<{ prefs: Record<string, boolean> }>(
      "PATCH",
      `/v1/driver/notification-prefs`,
      { ruleKey, enabled },
    );
  },

  /** Submit one inspection report. Returns the saved row.
   *  durationSeconds = wall clock from form open to submit (compliance
   *  signal — rubber-stamping a 59-item list takes about 8 s).
   *  locationLat/Lon = GPS at submit (proves the driver was with the
   *  truck and gives DOT a coord for any roadside follow-up). */
  submitInspection(body: {
    assetId?:         number | null;
    trailerId?:       number | null;
    /** Pre-trip (default) or post-trip end-of-shift condition pass. */
    kind?:            "pre_trip" | "post_trip";
    items:            InspectionItemPayload[];
    trailerItems?:    InspectionItemPayload[];
    notes?:           string;
    signedBy?:        string;
    durationSeconds?: number | null;
    locationLat?:     number | null;
    locationLon?:     number | null;
  }) {
    return req<{ inspection: { id: string; submitted_at: string; has_defects: boolean; kind?: string } }>(
      "POST", "/v1/driver/inspections", body,
    );
  },
  /** Truck History module (Curzon-only). Aggregated history for one truck
   *  or trailer: recent driver events, known damage, recent inspection
   *  defects, and the last cleanliness photo. 404s when the module is off. */
  getEquipmentHistory(kind: "asset" | "trailer", id: number) {
    return req<EquipmentHistory>(
      "GET", `/v1/driver/equipment/${kind}/${id}/history`,
    );
  },
  /** Upload one photo against an existing inspection. Pass `itemId`
   *  to tie it to a specific failed checklist row, or omit it for a
   *  general photo (truck nameplate, odometer, etc.). */
  uploadInspectionPhoto(reportId: string, form: FormData) {
    return req<{ photo: { id: string; item_id: string | null; storage_path: string; caption: string | null; uploaded_at: string } }>(
      "POST",
      `/v1/driver/inspections/${reportId}/photos`,
      form,
      { isFormData: true },
    );
  },
  /** Inspections this driver has submitted today (driver's UTC date).
   *  Drives the schedule-tab card state. */
  todaysInspections() {
    return req<{ inspections: TodayInspectionSummary[] }>(
      "GET", "/v1/driver/inspections/today",
    );
  },
};

export interface InspectionItemPayload {
  id:      string;
  section: string;
  label:   string;
  status:  "pass" | "fail" | "na";
  notes?:  string;
}

export interface EquipmentPhoto {
  id:         string;
  fileName?:  string;
  caption?:   string | null;
  itemId?:    string | null;
  uploadedAt: string;
  signedUrl?: string;
}

export interface EquipmentHistory {
  recentEvents: Array<{
    id: string; driverName: string | null; start: string; end: string;
    status: string; title: string; loadNum: string | null; internalLoadId: number | null;
  }>;
  knownDamage: Array<{
    source: "action_item" | "report"; id: string; title: string | null;
    description: string | null; priority: string | null; status: string;
    outOfService: boolean; reportedAt: string; fromInspection: boolean;
    photos: EquipmentPhoto[];
  }>;
  recentInspectionDefects: Array<{
    id: string; kind: string; date: string; signedBy: string;
    cleanlinessFlagged: boolean;
    failedItems: Array<{ id: string; label: string; section: string; notes: string | null }>;
    photos: EquipmentPhoto[];
  }>;
  lastCleanlinessPhoto: { signedUrl?: string; uploadedAt: string; date: string; signedBy: string } | null;
}

export interface TodayInspectionSummary {
  id:               string;
  asset_id:         number | null;
  trailer_id:       number | null;
  /** 'pre_trip' | 'post_trip' — drives the per-driver-per-day green state
   *  on each half of the inspection card. Older rows default to 'pre_trip'. */
  kind:             "pre_trip" | "post_trip";
  inspection_date:  string;
  has_defects:      boolean;
  submitted_at:     string;
  signed_by:        string;
  asset?:           { name: string; unit: string | null } | null;
  trailer?:         { name: string; trailer_number: string | null } | null;
}
