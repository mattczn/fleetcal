/**
 * Driver session lookup — calls /v1/driver/me with the active Supabase
 * access token. The API verifies the JWT, resolves the phone claim to a
 * drivers row, and returns the driver identity.
 */
import { railway, ApiError } from "@/lib/railway";

export interface DriverSession {
  driverId: number;
  orgId:    string;
  name:     string;
  phone:    string;
}

/**
 * Why the lookup failed, when it wasn't a clean "no driver for this
 * phone". Thrown (not returned) so React Query treats it as an error
 * and never caches it as data — a dropped connection must not persist
 * as "Account not found" across relaunches.
 */
export type DriverLookupFailure =
  | "ambiguous"     // 409 — phone is on more than one active driver row
  | "unauthorized"  // 401 — token rejected even after a refresh
  | "server"        // 5xx / unexpected status
  | "network";      // request never got an answer

export class DriverLookupError extends Error {
  constructor(public reason: DriverLookupFailure, cause?: unknown) {
    super(`driver lookup failed: ${reason}`);
    this.cause = cause;
  }
}

/**
 * Returns the driver, or null ONLY when the API confirms (404) that no
 * active driver row matches the signed-in phone. Every other failure
 * throws a DriverLookupError.
 */
export async function fetchDriverByPhone(
  // Param kept for back-compat with the old call site; ignored — the
  // server now resolves identity from the JWT, not a client-supplied phone.
  _rawPhone: string,
): Promise<DriverSession | null> {
  try {
    const me = await railway.me();
    return {
      driverId: me.driverId,
      orgId:    me.orgId,
      name:     me.name,
      phone:    me.phone,
    };
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 404) return null;
      console.error("fetchDriverByPhone:", err.status, err.message);
      if (err.status === 409) throw new DriverLookupError("ambiguous", err);
      if (err.status === 401) throw new DriverLookupError("unauthorized", err);
      throw new DriverLookupError("server", err);
    }
    console.error("fetchDriverByPhone:", err);
    throw new DriverLookupError("network", err);
  }
}
