import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import {
  fetchDriverByPhone,
  DriverLookupError,
  type DriverSession,
  type DriverLookupFailure,
} from "@/lib/api/session";

/** Why a signed-in driver can't get past sign-in, other than "no
 *  driver has this phone" (that's the separate not-found state). */
export type SignInProblem = DriverLookupFailure | "offline";

export type DriverSessionState =
  | { status: "loading"; supabaseSession: null; driver: null }
  | { status: "signed-out"; supabaseSession: null; driver: null }
  | { status: "loading-driver"; supabaseSession: Session; driver: null }
  | { status: "matched"; supabaseSession: Session; driver: DriverSession }
  | { status: "not-found"; supabaseSession: Session; driver: null }
  | { status: "problem"; supabaseSession: Session; driver: null; problem: SignInProblem };

export const DRIVER_SESSION_QUERY_KEY = "driver-by-phone";

/**
 * Single source of truth for "who's logged in and what driver record do they map to".
 * Combines:
 *  - Supabase OTP session (the auth token)
 *  - Driver record lookup by the auth'd phone (the dispatch-side identity)
 */
export function useDriverSession(): DriverSessionState {
  const [supabaseSession, setSupabaseSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState(false);

  useEffect(() => {
    supabase.auth.getSession()
      .then(({ data }) => setSupabaseSession(data.session))
      // If the stored session can't be read (e.g. Android restored the
      // app from a backup without its keystore key), fall through to
      // signed-out instead of sitting on the splash screen forever.
      .catch((err) => {
        console.error("useDriverSession: getSession failed", err);
        setSupabaseSession(null);
      })
      .finally(() => setAuthReady(true));
    const { data: listener } = supabase.auth.onAuthStateChange((_e, s) => {
      setSupabaseSession(s);
    });
    return () => listener.subscription.unsubscribe();
  }, []);

  const phone = supabaseSession?.user?.phone ?? null;
  const driverQuery = useQuery({
    queryKey: [DRIVER_SESSION_QUERY_KEY, phone],
    queryFn:  () => fetchDriverByPhone(phone!),
    enabled:  !!phone,
    staleTime: 5 * 60 * 1000,
    // Retrying won't change a duplicate-phone or rejected-token answer;
    // only retry the transient ones.
    retry: (failureCount, err) =>
      err instanceof DriverLookupError &&
      (err.reason === "network" || err.reason === "server") &&
      failureCount < 2,
  });

  if (!authReady) {
    return { status: "loading", supabaseSession: null, driver: null };
  }
  if (!supabaseSession) {
    return { status: "signed-out", supabaseSession: null, driver: null };
  }
  // Cached driver wins over a later failed refetch, so a driver who
  // signed in before keeps working through a dead zone or API blip.
  if (driverQuery.data) {
    return { status: "matched", supabaseSession, driver: driverQuery.data };
  }
  // Only a confirmed 404 lands on not-found. Network / server / auth
  // failures throw instead (see fetchDriverByPhone), so they can't be
  // mistaken for — or cached as — "this phone has no account".
  if (driverQuery.data === null) {
    return { status: "not-found", supabaseSession, driver: null };
  }
  if (driverQuery.isError) {
    const problem: SignInProblem =
      driverQuery.error instanceof DriverLookupError ? driverQuery.error.reason : "server";
    return { status: "problem", supabaseSession, driver: null, problem };
  }
  // Offline with nothing cached: the query is paused and would sit on
  // the splash screen indefinitely. Say so instead.
  if (driverQuery.fetchStatus === "paused") {
    return { status: "problem", supabaseSession, driver: null, problem: "offline" };
  }
  return { status: "loading-driver", supabaseSession, driver: null };
}
