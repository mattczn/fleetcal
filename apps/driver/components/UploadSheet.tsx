import React, { useEffect, useState } from "react";
import {
  View, Text, TouchableOpacity, Modal, ActivityIndicator, Alert, Pressable,
} from "react-native";
import * as ImagePicker from "expo-image-picker";
import * as DocumentPicker from "expo-document-picker";
import DocumentScanner from "react-native-document-scanner-plugin";
import { ScanLine, Camera, Image as ImageIcon, FileText, X, Check, Layers } from "lucide-react-native";
import { uploadDocument, type DocumentKind } from "@/lib/api/documents";
import { fetchOrgSettings } from "@/lib/api/orgSettings";
import { enqueueUpload, drainQueue } from "@/lib/uploadQueue";
import { isRetryableError, userFacingError } from "@/lib/railway";
import { compressImage, imagesToPdf, buildFileName, extensionFor, baseNameFor } from "@/lib/uploadPrep";
import { rememberCameraLaunch, forgetCameraLaunch } from "@/lib/cameraRecovery";
import { useOnline } from "@/lib/useOnline";
import { useQuery } from "@tanstack/react-query";
import { useTheme } from "@/lib/ThemeProvider";

const txt = (weight: 500 | 600 | 700 | 800) => ({
  fontFamily:
    weight === 500 ? "PlusJakartaSans_500Medium"  :
    weight === 600 ? "PlusJakartaSans_600SemiBold" :
    weight === 700 ? "PlusJakartaSans_700Bold"     :
                     "PlusJakartaSans_800ExtraBold",
});

type Props = {
  eventId:    string;
  loadNum?:   string;
  orgId:      string;
  driverId:   number;
  driverName?: string;
  visible:    boolean;
  onClose:    () => void;
  /** Fires after a successful upload (live or queued). The sheet has
   *  already auto-named the file by document type, so the caller's
   *  job is just to refresh the docs list. */
  onUploaded: () => void;
};

type Step = "idle" | "scanning" | "preparing" | "converting" | "uploading";

// Per-kind label + accent — these are the kinds drivers may upload.
// rate_con and invoice are intentionally absent (dispatcher-only). The
// runtime list passed to the picker is filtered further by the org's
// document_types config (Settings → Documents).
function kindPresets(C: ReturnType<typeof useTheme>["C"]): Record<DocumentKind, { label: string; tint: string }> {
  return {
    pod:           { label: "POD",     tint: C.greenInk },
    bol:           { label: "BOL",     tint: C.blue },
    scale:         { label: "Scale",   tint: C.amberInk },
    lumper:        { label: "Lumper",  tint: C.amberInk },
    receipt:       { label: "Receipt", tint: C.redInk },
    driver_sheet:  { label: "Sheet",   tint: C.purple },
    relay_handoff: { label: "Handoff", tint: C.purple },
    other:         { label: "Other",   tint: C.t3 },
    // Listed for type-completeness only. Filtered out before render.
    rate_con:      { label: "Rate Con", tint: C.amberInk },
    invoice:       { label: "Invoice",  tint: C.redInk },
  };
}

export function UploadSheet({ eventId, loadNum, orgId, driverId, driverName, visible, onClose, onUploaded }: Props) {
  const { C, SHADOW, ACCENT } = useTheme();
  const KIND_PRESETS = kindPresets(C);
  const [step, setStep] = useState<Step>("idle");
  const online = useOnline();

  // Fetch the org's allowed driver upload kinds. Cached at the React
  // Query layer so reopening the sheet doesn't re-fetch on every tap.
  // While loading, fall back to the conservative default (every kind
  // except rate_con/invoice) so a slow settings fetch doesn't gate the
  // entire upload UI.
  const { data: orgSettings } = useQuery({
    queryKey: ["org-settings", orgId],
    queryFn:  () => fetchOrgSettings(orgId),
    staleTime: 5 * 60 * 1000,
  });
  const allowedKinds: DocumentKind[] = (
    orgSettings?.driverUploadKinds ?? ["pod", "bol", "scale", "lumper", "receipt", "driver_sheet", "relay_handoff", "other"]
  ).filter((k): k is DocumentKind => k in KIND_PRESETS && k !== "rate_con" && k !== "invoice");

  // Selected kind. Default to the first allowed kind so a tap on a
  // source immediately works — drivers don't have to remember to pick
  // one. They can still change it before tapping a source.
  const [kind, setKind] = useState<DocumentKind>(allowedKinds[0] ?? "other");
  useEffect(() => {
    // If the allowed list changes (org settings hydrate, or admin
    // disables a kind), snap to a still-allowed default.
    if (!allowedKinds.includes(kind) && allowedKinds.length > 0) {
      setKind(allowedKinds[0]);
    }
  }, [allowedKinds, kind]);

  /** Run a source handler; any error becomes an alert instead of a
   *  silent no-op with the sheet stuck mid-step. */
  async function guarded(title: string, fn: () => Promise<void>) {
    try {
      await fn();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "";
      if (!msg.toLowerCase().includes("cancel")) {
        console.error(`UploadSheet ${title}:`, err);
        Alert.alert(title, msg || "Something went wrong. Please try again.");
      }
      setStep("idle");
    }
  }

  const cameraContext = { eventId, orgId, driverId, driverName, kind, loadNum };

  async function ensureCameraPermission(): Promise<boolean> {
    const { status } = await ImagePicker.requestCameraPermissionsAsync();
    if (status !== "granted") {
      Alert.alert("Permission needed", "Camera access is required to capture documents.");
      return false;
    }
    return true;
  }

  const scanToPdf = () => guarded("Scan failed", async () => {
    setStep("scanning");
    const { scannedImages } = await DocumentScanner.scanDocument({
      croppedImageQuality: 90,
    });
    if (!scannedImages || scannedImages.length === 0) { setStep("idle"); return; }
    setStep("converting");
    const uri = await imagesToPdf(scannedImages);
    await doUpload(uri, buildFileName(kind, loadNum, "", "pdf"), "application/pdf");
  });

  const handleCamera = () => guarded("Photo failed", async () => {
    if (!(await ensureCameraPermission())) return;
    // Saved so the photo can be recovered if Android kills the app
    // while the camera is open (see lib/cameraRecovery.ts).
    await rememberCameraLaunch({ ...cameraContext, flow: "photo", pages: [] });
    let result: ImagePicker.ImagePickerResult;
    try {
      result = await ImagePicker.launchCameraAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images, quality: 0.9, allowsEditing: false,
      });
    } finally {
      await forgetCameraLaunch();
    }
    if (!result.canceled && result.assets[0]) {
      setStep("preparing");
      const compressed = await compressImage(result.assets[0].uri);
      await doUpload(compressed.uri, buildFileName(kind, loadNum, "", "jpg"), compressed.mimeType);
    }
  });

  const handleGallery = () => guarded("Couldn't use that photo", async () => {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images, quality: 0.9, allowsEditing: false,
    });
    if (!result.canceled && result.assets[0]) {
      setStep("preparing");
      const compressed = await compressImage(result.assets[0].uri);
      await doUpload(compressed.uri, buildFileName(kind, loadNum, "", "jpg"), compressed.mimeType);
    }
  });

  const handleFile = () => guarded("Couldn't use that file", async () => {
    const result = await DocumentPicker.getDocumentAsync({ type: ["application/pdf", "image/*"] });
    if (!result.canceled && result.assets[0]) {
      const a = result.assets[0];
      const isImage = (a.mimeType ?? "").startsWith("image/");
      let uri = a.uri;
      let mime = a.mimeType ?? "application/octet-stream";
      let ext = extensionFor(a.name, a.mimeType);
      if (isImage) {
        setStep("preparing");
        const compressed = await compressImage(a.uri);
        uri = compressed.uri;
        mime = compressed.mimeType;
        ext = "jpg";
      }
      await doUpload(uri, buildFileName(kind, loadNum, baseNameFor(a.name, a.mimeType), ext), mime);
    }
  });

  const multiPhotoToPdf = () => guarded("Couldn't build PDF", async () => {
    if (!(await ensureCameraPermission())) return;

    const photoUris: string[] = [];
    let keepShooting = true;
    try {
      while (keepShooting) {
        // Re-saved before every shot so the pages captured so far
        // survive Android killing the app mid-capture.
        await rememberCameraLaunch({ ...cameraContext, flow: "pages", pages: photoUris });
        const result = await ImagePicker.launchCameraAsync({
          mediaTypes: ImagePicker.MediaTypeOptions.Images, quality: 0.85, allowsEditing: false,
        });
        if (result.canceled || !result.assets[0]) {
          if (photoUris.length === 0) return; // cancelled before any capture
          break;
        }
        photoUris.push(result.assets[0].uri);
        await rememberCameraLaunch({ ...cameraContext, flow: "pages", pages: photoUris });

        keepShooting = await new Promise<boolean>((resolve) => {
          Alert.alert(
            `${photoUris.length} page${photoUris.length === 1 ? "" : "s"} captured`,
            "Take another or finish?",
            [
              { text: "Finish",       onPress: () => resolve(false) },
              { text: "Take another", onPress: () => resolve(true)  },
            ],
            { cancelable: false },
          );
        });
      }
    } finally {
      await forgetCameraLaunch();
    }
    if (photoUris.length === 0) return;

    setStep("converting");
    const uri = await imagesToPdf(photoUris);
    await doUpload(uri, buildFileName(kind, loadNum, "", "pdf"), "application/pdf");
  });

  async function queueForLater(fileUri: string, fileName: string, mimeType: string, title: string, message: string) {
    await enqueueUpload({ fileUri, fileName, mimeType, eventId, orgId, driverId, driverName, kind });
    Alert.alert(title, message);
    onUploaded();
    onClose();
  }

  async function doUpload(fileUri: string, fileName: string, mimeType: string) {
    setStep("uploading");
    try {
      // Offline path: enqueue and exit. The file gets copied into the
      // app's document directory (so the OS can't purge it from cache)
      // and the queue uploads it on reconnect.
      if (online === false) {
        try {
          await queueForLater(fileUri, fileName, mimeType, "Saved for upload",
            "You're offline — this document will upload automatically when you reconnect.");
        } catch (err) {
          Alert.alert("Save failed", err instanceof Error ? err.message : "Could not save for offline upload");
        }
        return;
      }
      try {
        await uploadDocument({ fileUri, fileName, mimeType, eventId, orgId, driverId, driverName, kind });
        onUploaded();
        onClose();
      } catch (err) {
        // Queue anything that might succeed later: no answer at all
        // (signal dropped, timed out) or a temporary server error. The
        // old check matched words in the error text, which missed
        // timeouts and server errors and sent the driver back to retry
        // by hand. A rejection that won't change (wrong file, load
        // reassigned) is shown instead of queued forever.
        if (isRetryableError(err)) {
          try {
            await queueForLater(fileUri, fileName, mimeType, "Saved for upload",
              "The upload didn't go through — we've saved it and will keep retrying automatically.");
            void drainQueue();
          } catch {
            Alert.alert("Upload failed", userFacingError(err));
          }
        } else {
          Alert.alert("Upload failed", userFacingError(err, "The server didn't accept this file."));
        }
      }
    } finally {
      setStep("idle");
    }
  }

  const busy = step !== "idle";
  const busyLabel =
    step === "scanning"   ? "Scanning…" :
    step === "preparing"  ? "Preparing photo…" :
    step === "converting" ? "Building PDF…" :
    step === "uploading"  ? "Uploading…" : "";

  const options: { label: string; sub: string; Icon: typeof ScanLine; action: () => void; primary?: boolean }[] = [
    { label: "Scan Document",       sub: "Auto-crop & filter, multi-page PDF",  Icon: ScanLine,  action: scanToPdf,        primary: true },
    { label: "Photos to PDF",       sub: "Take multiple photos, combined PDF",   Icon: Layers,    action: multiPhotoToPdf                },
    { label: "Take Photo",          sub: "Single image from camera",             Icon: Camera,    action: handleCamera                   },
    { label: "Photo Library",       sub: "Pick existing photo",                  Icon: ImageIcon, action: handleGallery                  },
    { label: "Browse Files",        sub: "PDF or image from Files",              Icon: FileText,  action: handleFile                     },
  ];

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable onPress={onClose} style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.45)", justifyContent: "flex-end" }}>
        <Pressable onPress={(e) => e.stopPropagation()}
          style={{
            backgroundColor: C.surface,
            borderTopLeftRadius: 22, borderTopRightRadius: 22,
            paddingHorizontal: 18, paddingTop: 8, paddingBottom: 28,
          }}
        >
          {/* Handle */}
          <View style={{ width: 36, height: 4, borderRadius: 2, backgroundColor: C.border, alignSelf: "center", marginBottom: 14 }} />

          {/* Header */}
          <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 4 }}>
            <Text style={[txt(800), { fontSize: 18, color: C.t1, flex: 1 }]}>Add document</Text>
            <TouchableOpacity onPress={onClose} hitSlop={10}>
              <X size={20} color={C.t3} strokeWidth={2.2} />
            </TouchableOpacity>
          </View>
          <Text style={[txt(500), { fontSize: 13, color: C.t3, marginBottom: 14 }]}>
            Pick a document type, then choose a source. Your file is named for you using the load number and type.
          </Text>

          {/* Document type picker — must be picked before tapping a
              source. Filtered by the org's `driverUploadKinds` (Settings
              → Documents). rate_con + invoice are excluded by hard
              policy at the API too, so even a tampered list can't
              upload as those kinds. */}
          <Text style={[txt(800), { fontSize: 11, letterSpacing: 1, color: C.t3, textTransform: "uppercase", marginBottom: 8 }]}>
            Document type
          </Text>
          {/* Defense-in-depth: if the server's allow-list arrives empty
              (org-config corruption, brand-new org pre-defaults, etc.),
              show a clear error instead of an invisible/blank chip rail
              that silently breaks the upload flow. */}
          {allowedKinds.length === 0 && (
            <View style={{
              padding: 12, borderRadius: 10, marginBottom: 12,
              backgroundColor: C.amberBg, borderWidth: 1, borderColor: C.amberBg,
            }}>
              <Text style={[txt(700), { fontSize: 13, color: C.amberInk, marginBottom: 2 }]}>
                No document types configured
              </Text>
              <Text style={[txt(500), { fontSize: 12, color: C.amberInk }]}>
                Ask dispatch to enable document types in Settings → Documents.
              </Text>
            </View>
          )}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginBottom: 18 }}>
            {allowedKinds.map((k) => {
              const preset = KIND_PRESETS[k];
              const active = kind === k;
              return (
                <TouchableOpacity
                  key={k}
                  onPress={() => setKind(k)}
                  activeOpacity={0.7}
                  style={{
                    paddingVertical: 9,
                    paddingHorizontal: 12,
                    borderRadius: 10,
                    backgroundColor: active ? `${preset.tint}15` : C.bg,
                    borderWidth: 1.5,
                    borderColor: active ? preset.tint : C.border,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  {active ? <Check size={12} color={preset.tint} strokeWidth={2.6} /> : null}
                  <Text style={[txt(800), { fontSize: 12, color: active ? preset.tint : C.t3, letterSpacing: 0.3 }]}>
                    {preset.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          {/* Sources */}
          {busy ? (
            <View style={{ paddingVertical: 36, alignItems: "center" }}>
              <ActivityIndicator size="large" color={ACCENT} />
              <Text style={[txt(700), { fontSize: 13, color: C.t2, marginTop: 12 }]}>{busyLabel}</Text>
            </View>
          ) : (
            <View style={{ borderRadius: 12, overflow: "hidden", borderWidth: 1, borderColor: C.border }}>
              {options.map((opt, i) => (
                <TouchableOpacity key={opt.label} onPress={opt.action} activeOpacity={0.7}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 14,
                    paddingHorizontal: 14,
                    paddingVertical: 14,
                    backgroundColor: C.surface,
                    borderTopWidth: i === 0 ? 0 : 1,
                    borderTopColor: C.borderSoft,
                  }}
                >
                  <View
                    style={{
                      width: 40, height: 40, borderRadius: 12,
                      backgroundColor: opt.primary ? C.blueBg : C.borderSoft,
                      alignItems: "center", justifyContent: "center",
                    }}
                  >
                    <opt.Icon size={18} color={opt.primary ? ACCENT : C.t2} strokeWidth={2.2} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[txt(800), { fontSize: 14, color: opt.primary ? ACCENT : C.t1 }]}>
                      {opt.label}
                    </Text>
                    <Text style={[txt(500), { fontSize: 12, color: C.t3, marginTop: 1 }]}>
                      {opt.sub}
                    </Text>
                  </View>
                </TouchableOpacity>
              ))}
            </View>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  );
}
