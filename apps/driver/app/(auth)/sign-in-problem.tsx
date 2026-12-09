import React, { useState } from "react";
import { View, Text, TouchableOpacity, ActivityIndicator } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams } from "expo-router";
import { ShieldAlert, WifiOff, Users, RefreshCw } from "lucide-react-native";
import { supabase } from "@/lib/supabase";
import { queryClient } from "@/lib/queryClient";
import { DRIVER_SESSION_QUERY_KEY, type SignInProblem } from "@/lib/useDriverSession";

const txt = (weight: 500 | 600 | 700 | 800) => ({
  fontFamily:
    weight === 500 ? "PlusJakartaSans_500Medium"  :
    weight === 600 ? "PlusJakartaSans_600SemiBold" :
    weight === 700 ? "PlusJakartaSans_700Bold"     :
                     "PlusJakartaSans_800ExtraBold",
});

type Copy = {
  Icon:    typeof ShieldAlert;
  title:   string;
  body:    string;
  /** Show "Try again". Pointless when retrying can't change the answer. */
  canRetry: boolean;
  /** Label for the sign-out button. */
  signOutLabel: string;
};

const COPY: Record<SignInProblem, Copy> = {
  offline: {
    Icon: WifiOff,
    title: "You're offline",
    body: "Connect to cell service or Wi-Fi to finish signing in. This screen will move on by itself once you're back online.",
    canRetry: true,
    signOutLabel: "Use a different number",
  },
  network: {
    Icon: WifiOff,
    title: "Couldn't reach FleetCal",
    body: "Your connection dropped while we were checking your account. Move somewhere with better signal and try again.",
    canRetry: true,
    signOutLabel: "Use a different number",
  },
  server: {
    Icon: RefreshCw,
    title: "Something went wrong",
    body: "FleetCal couldn't check your account just now. This is on our end, not yours — try again in a minute.",
    canRetry: true,
    signOutLabel: "Use a different number",
  },
  ambiguous: {
    Icon: Users,
    title: "Your number is on two driver profiles",
    body: "Your phone number is saved on more than one active driver profile, so we can't tell which one is you. Ask dispatch to remove your number from the extra profile, then try again.",
    canRetry: true,
    signOutLabel: "Use a different number",
  },
  unauthorized: {
    Icon: ShieldAlert,
    title: "Please sign in again",
    body: "Your sign-in has expired. We'll text you a new code.",
    canRetry: false,
    signOutLabel: "Sign in again",
  },
};

function isProblem(v: unknown): v is SignInProblem {
  return typeof v === "string" && v in COPY;
}

export default function SignInProblemScreen() {
  const { reason } = useLocalSearchParams<{ reason?: string }>();
  const copy = COPY[isProblem(reason) ? reason : "server"];
  const [retrying, setRetrying] = useState(false);

  async function handleRetry() {
    setRetrying(true);
    try {
      // The root layout watches this query and routes on the result.
      await queryClient.refetchQueries({ queryKey: [DRIVER_SESSION_QUERY_KEY] });
    } finally {
      setRetrying(false);
    }
  }

  async function handleSignOut() {
    await supabase.auth.signOut();
  }

  const { Icon } = copy;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: "#1a2332" }}>
      <View style={{ flex: 1, paddingHorizontal: 26, justifyContent: "center" }}>
        <View
          style={{
            width: 56, height: 56, borderRadius: 16,
            backgroundColor: "rgba(234,67,53,0.12)",
            alignItems: "center", justifyContent: "center",
            marginBottom: 20,
            borderWidth: 1, borderColor: "rgba(234,67,53,0.3)",
          }}
        >
          <Icon size={28} color="#ea4335" strokeWidth={2.2} />
        </View>

        <Text style={[txt(800), { fontSize: 28, color: "#ffffff", letterSpacing: -0.4 }]}>
          {copy.title}
        </Text>
        <Text
          style={[
            txt(500),
            { fontSize: 15, color: "rgba(255,255,255,0.6)", lineHeight: 22, marginTop: 10, marginBottom: 32 },
          ]}
        >
          {copy.body}
        </Text>

        {copy.canRetry && (
          <TouchableOpacity
            activeOpacity={0.85}
            onPress={handleRetry}
            disabled={retrying}
            style={{
              backgroundColor: "#1a73e8",
              borderRadius: 14,
              paddingVertical: 16,
              alignItems: "center",
              marginBottom: 12,
            }}
          >
            {retrying
              ? <ActivityIndicator color="#ffffff" />
              : <Text style={[txt(700), { color: "#ffffff", fontSize: 14 }]}>Try again</Text>}
          </TouchableOpacity>
        )}

        <TouchableOpacity
          activeOpacity={0.85}
          onPress={handleSignOut}
          style={{
            backgroundColor: copy.canRetry ? "rgba(255,255,255,0.08)" : "#1a73e8",
            borderColor: "rgba(255,255,255,0.18)",
            borderWidth: copy.canRetry ? 1 : 0,
            borderRadius: 14,
            paddingVertical: 16,
            alignItems: "center",
          }}
        >
          <Text style={[txt(700), { color: "#ffffff", fontSize: 14 }]}>
            {copy.signOutLabel}
          </Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}
