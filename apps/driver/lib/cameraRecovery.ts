/**
 * Recover paperwork photos when Android kills the app mid-capture.
 *
 * On low-memory Android phones the OS often destroys the app while the
 * camera is open. When the driver takes the photo and comes back, the
 * app restarts from scratch: the upload sheet that was waiting for the
 * photo no longer exists, and the photo was silently lost. For the
 * "Photos to PDF" flow every page captured so far was lost too.
 *
 * expo-image-picker keeps the photo for us (getPendingResultAsync), but
 * not what it was FOR. So before opening the camera we save that context
 * — which load, which document type, pages so far — and on the next
 * launch we finish the job by handing the result to the upload queue.
 */
import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as ImagePicker from "expo-image-picker";
import type { DocumentKind } from "@/lib/api/documents";
import { enqueueUpload, drainQueue } from "@/lib/uploadQueue";
import { compressImage, imagesToPdf, buildFileName } from "@/lib/uploadPrep";

const KEY = "fleetcal-camera-pending-v1";
// Ignore context older than this — it belongs to some earlier session,
// not to a capture the driver is coming back from.
const MAX_AGE_MS = 60 * 60 * 1000;

export interface CameraContext {
  /** "photo": single image upload. "pages": multi-photo PDF. */
  flow:        "photo" | "pages";
  eventId:     string;
  orgId:       string;
  driverId:    number;
  driverName?: string;
  kind:        DocumentKind;
  loadNum?:    string;
  /** Pages already captured in a "pages" flow. */
  pages:       string[];
  savedAt:     number;
}

/** Call right before launchCameraAsync. */
export async function rememberCameraLaunch(ctx: Omit<CameraContext, "savedAt">): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify({ ...ctx, savedAt: Date.now() }));
  } catch (err) {
    console.warn("cameraRecovery: could not save context", err);
  }
}

/** Call once the capture flow finishes normally (or is cancelled). */
export async function forgetCameraLaunch(): Promise<void> {
  if (Platform.OS !== "android") return;
  await AsyncStorage.removeItem(KEY).catch(() => {});
}

export type RecoveryResult =
  | { status: "none" }
  | { status: "recovered"; pages: number; loadNum?: string }
  | { status: "failed"; message: string };

/**
 * Run once per launch, after the driver is signed in. Finishes an
 * interrupted capture by queueing it for upload.
 */
export async function recoverInterruptedCapture(): Promise<RecoveryResult> {
  if (Platform.OS !== "android") return { status: "none" };

  let ctx: CameraContext | null = null;
  try {
    const raw = await AsyncStorage.getItem(KEY);
    ctx = raw ? JSON.parse(raw) as CameraContext : null;
  } catch {
    ctx = null;
  }
  // Always ask the picker, so a stale pending result can't leak into a
  // later launch — even when we have no context to go with it.
  const pending = await ImagePicker.getPendingResultAsync().catch(() => null);
  await forgetCameraLaunch();

  if (!ctx || Date.now() - ctx.savedAt > MAX_AGE_MS) return { status: "none" };

  const newPhoto =
    pending && "canceled" in pending && !pending.canceled && pending.assets?.[0]
      ? pending.assets[0].uri
      : null;
  const pages = [...ctx.pages, ...(newPhoto ? [newPhoto] : [])];
  if (pages.length === 0) return { status: "none" };

  try {
    if (ctx.flow === "photo") {
      const compressed = await compressImage(pages[0]);
      await enqueueUpload({
        fileUri:  compressed.uri,
        fileName: buildFileName(ctx.kind, ctx.loadNum, "", "jpg"),
        mimeType: compressed.mimeType,
        eventId:  ctx.eventId, orgId: ctx.orgId, driverId: ctx.driverId,
        driverName: ctx.driverName, kind: ctx.kind,
      });
    } else {
      const pdf = await imagesToPdf(pages);
      await enqueueUpload({
        fileUri:  pdf,
        fileName: buildFileName(ctx.kind, ctx.loadNum, "", "pdf"),
        mimeType: "application/pdf",
        eventId:  ctx.eventId, orgId: ctx.orgId, driverId: ctx.driverId,
        driverName: ctx.driverName, kind: ctx.kind,
      });
    }
    void drainQueue();
    return { status: "recovered", pages: pages.length, loadNum: ctx.loadNum };
  } catch (err) {
    console.error("cameraRecovery: could not recover capture", err);
    return {
      status: "failed",
      message: "Some photos you took couldn't be saved — the photo files were already gone. Please take them again.",
    };
  }
}
