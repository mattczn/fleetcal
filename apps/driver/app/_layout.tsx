import React, { useEffect, useRef } from "react";
import { View, ActivityIndicator, Alert, AppState, type AppStateStatus } from "react-native";
import { Stack, useRouter, useSegments } from "expo-router";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client";
import NetInfo from "@react-native-community/netinfo";
import {
  useFonts,
  PlusJakartaSans_500Medium,
  PlusJakartaSans_600SemiBold,
  PlusJakartaSans_700Bold,
  PlusJakartaSans_800ExtraBold,
} from "@expo-google-fonts/plus-jakarta-sans";
import {
  JetBrainsMono_600SemiBold,
  JetBrainsMono_700Bold,
} from "@expo-google-fonts/jetbrains-mono";
import { useDriverSession, type DriverSessionState } from "@/lib/useDriverSession";
import { queryClient, asyncStoragePersister, PERSIST_MAX_AGE } from "@/lib/queryClient";
import { drainQueue } from "@/lib/uploadQueue";
import { recoverInterruptedCapture } from "@/lib/cameraRecovery";
import { ThemeProvider } from "@/lib/ThemeProvider";

// Drive React Query's online state from NetInfo so paused mutations
// auto-resume the moment the radio comes back. Default behavior in
// React Native is "always online" because there's no `window.online`
// event — without this wiring, a mutation fired in airplane mode
// would attempt the network request, fail, and not retry on its own.
//
// The same listener also drives the document upload queue: any PDFs /
// photos enqueued while offline get drained when NetInfo flips online.
// React Query mutations and the upload queue are intentionally separate
// systems because FormData payloads don't serialize through the React
// Query persister — see lib/uploadQueue.ts for why.
// Drive React Query's focus state from AppState so any query with a
// `refetchInterval` (truck-location on the load screen, etc.)
// automatically pauses when the app backgrounds and resumes — with
// one immediate refetch — when the driver returns.
// Without this wiring, polling continues at full cadence even while
// the phone is locked, burning Motive quota for no UX benefit.
AppState.addEventListener("change", (state: AppStateStatus) => {
  focusManager.setFocused(state === "active");
  // Retry queued uploads when the driver comes back to the app — the
  // retry timer doesn't run while Android has the app suspended.
  if (state === "active" && onlineManager.isOnline()) void drainQueue();
});

let lastOnline: boolean | null = null;
onlineManager.setEventListener(setOnline => {
  return NetInfo.addEventListener(state => {
    const reachable = state.isInternetReachable;
    const isOnline = reachable === null ? !!state.isConnected : !!reachable;
    setOnline(isOnline);
    // Only drain on a false→true edge, not on every online tick.
    if (isOnline && lastOnline !== true) {
      void drainQueue(entry => {
        // Refresh the documents list for the load this upload was for,
        // so the freshly-replayed doc appears without a manual pull-down.
        queryClient.invalidateQueries({ queryKey: ["documents", entry.eventId] });
      });
    }
    lastOnline = isOnline;
  });
});

function RootNavigator({ session }: { session: DriverSessionState }) {
  const segments = useSegments();
  const router = useRouter();
  const shownProblem = useRef<string | null>(null);

  useEffect(() => {
    // Typed routes narrow `segments` to the current route's shape, which
    // rejects index 1 here; we only compare strings, so widen it.
    const [group, screen] = segments as string[];
    const inAuth = group === "(auth)";
    const onLogin = inAuth && screen === "login";
    const onNotFound = inAuth && screen === "not-found";
    const onProblem = inAuth && screen === "sign-in-problem";

    if (session.status === "signed-out") {
      if (!onLogin) router.replace("/(auth)/login");
      return;
    }
    if (session.status === "not-found") {
      if (!onNotFound) router.replace("/(auth)/not-found");
      return;
    }
    if (session.status === "problem") {
      // Re-replace when the reason changes (e.g. offline → server) so
      // the screen's copy stays accurate.
      if (!onProblem || shownProblem.current !== session.problem) {
        shownProblem.current = session.problem;
        router.replace({ pathname: "/(auth)/sign-in-problem", params: { reason: session.problem } });
      }
      return;
    }
    shownProblem.current = null;
    if (session.status === "matched") {
      if (inAuth) router.replace("/");
      return;
    }
  }, [session.status, session.status === "problem" ? session.problem : null, segments]);

  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="(auth)" />
      <Stack.Screen name="(app)" />
    </Stack>
  );
}

export default function RootLayout() {
  return (
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={{
        persister: asyncStoragePersister,
        maxAge:    PERSIST_MAX_AGE,
        // Bump when the cache shape changes (e.g. Load type fields)
        // so old persisted blobs are discarded on next launch.
        buster:    "v1",
      }}
      onSuccess={() => {
        // Resume any mutations that were paused (queued) because the
        // device was offline when they fired. Runs after the persister
        // rehydrates, so check-ins / status updates that the driver
        // submitted in a dead zone replay automatically.
        queryClient.resumePausedMutations();
        // Also try draining the document upload queue once at startup
        // in case the app was relaunched online while items were still
        // pending (i.e. before the NetInfo edge listener fires).
        void drainQueue(entry => {
          queryClient.invalidateQueries({ queryKey: ["documents", entry.eventId] });
        });
      }}
    >
      <ThemeProvider>
        <RootLayoutInner />
      </ThemeProvider>
    </PersistQueryClientProvider>
  );
}

// Once per app process: finish a paperwork capture that Android
// interrupted by killing the app while the camera was open.
let recoveryChecked = false;

function RootLayoutInner() {
  const session = useDriverSession();

  useEffect(() => {
    if (session.status !== "matched" || recoveryChecked) return;
    recoveryChecked = true;
    void recoverInterruptedCapture().then((r) => {
      if (r.status === "recovered") {
        Alert.alert(
          "Photos recovered",
          `Your phone closed FleetCal while the camera was open. We saved ` +
          `${r.pages === 1 ? "your photo" : `your ${r.pages} pages`}` +
          `${r.loadNum ? ` for load ${r.loadNum}` : ""} and are uploading ` +
          `${r.pages === 1 ? "it" : "them"} now.`,
        );
      } else if (r.status === "failed") {
        Alert.alert("Photos not saved", r.message);
      }
    });
  }, [session.status]);
  const [fontsLoaded] = useFonts({
    PlusJakartaSans_500Medium,
    PlusJakartaSans_600SemiBold,
    PlusJakartaSans_700Bold,
    PlusJakartaSans_800ExtraBold,
    JetBrainsMono_600SemiBold,
    JetBrainsMono_700Bold,
  });

  if (!fontsLoaded || session.status === "loading" || session.status === "loading-driver") {
    return (
      <View className="flex-1 bg-brand-navy items-center justify-center">
        <ActivityIndicator color="#1a73e8" />
      </View>
    );
  }

  return <RootNavigator session={session} />;
}
