// react-native-url-polyfill was needed on pre-0.72 React Native. RN 0.83
// (this app) ships URL + URLSearchParams natively, so the polyfill is dead
// weight that pulled in a broken transitive-dep chain (buffer / punycode /
// webidl-conversions / whatwg-url-without-unicode). Don't add it back.
import { createClient } from "@supabase/supabase-js";
import * as SecureStore from "expo-secure-store";

const SUPABASE_URL = process.env.EXPO_PUBLIC_SUPABASE_URL ?? "";
const SUPABASE_ANON_KEY = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? "";

// expo-secure-store only promises to hold ~2 KB per key, and a Supabase
// session (JWT + refresh token + user object) is often bigger. When the
// write fails the driver silently loses their sign-in and has to get a
// new SMS code. So values over CHUNK_SIZE are split across numbered keys:
//   <key>           — used as-is for small values (also every pre-existing
//                     session, so nobody is signed out by this change)
//   <key>__n        — chunk count for a large value
//   <key>__0..n-1   — the chunks
// Still encrypted at rest; no new native module, so this ships over OTA.
const CHUNK_SIZE = 1800;
const countKey = (key: string) => `${key}__n`;
const chunkKey = (key: string, i: number) => `${key}__${i}`;

async function removeChunks(key: string): Promise<void> {
  const raw = await SecureStore.getItemAsync(countKey(key)).catch(() => null);
  const n = raw ? parseInt(raw, 10) : 0;
  await Promise.all([
    SecureStore.deleteItemAsync(countKey(key)).catch(() => {}),
    ...Array.from({ length: Number.isFinite(n) ? n : 0 }, (_, i) =>
      SecureStore.deleteItemAsync(chunkKey(key, i)).catch(() => {})),
  ]);
}

const ExpoSecureStoreAdapter = {
  async getItem(key: string): Promise<string | null> {
    try {
      const whole = await SecureStore.getItemAsync(key);
      if (whole !== null) return whole;
      const raw = await SecureStore.getItemAsync(countKey(key));
      if (!raw) return null;
      const n = parseInt(raw, 10);
      const parts = await Promise.all(
        Array.from({ length: n }, (_, i) => SecureStore.getItemAsync(chunkKey(key, i))),
      );
      // A missing chunk means a half-finished write; treat as signed out
      // rather than handing supabase-js corrupt JSON.
      if (parts.some((p) => p === null)) return null;
      return parts.join("");
    } catch (err) {
      // Android throws here when the keystore key is gone but the
      // encrypted value isn't (e.g. app data restored from a backup onto
      // a new phone). Clear it so the driver lands on the sign-in screen
      // instead of a stuck splash.
      console.warn("secure store read failed; clearing", key, err);
      await ExpoSecureStoreAdapter.removeItem(key);
      return null;
    }
  },
  async setItem(key: string, value: string): Promise<void> {
    if (value.length <= CHUNK_SIZE) {
      await SecureStore.setItemAsync(key, value);
      await removeChunks(key);
      return;
    }
    const n = Math.ceil(value.length / CHUNK_SIZE);
    // Clear any old chunks first so a shorter value can't leave stale
    // trailing chunks from a longer one.
    await removeChunks(key);
    for (let i = 0; i < n; i++) {
      await SecureStore.setItemAsync(chunkKey(key, i), value.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE));
    }
    // Count written last: until it exists, readers see no chunked value.
    await SecureStore.setItemAsync(countKey(key), String(n));
    await SecureStore.deleteItemAsync(key).catch(() => {});
  },
  async removeItem(key: string): Promise<void> {
    await Promise.all([
      SecureStore.deleteItemAsync(key).catch(() => {}),
      removeChunks(key),
    ]);
  },
};

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    storage: ExpoSecureStoreAdapter,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});
