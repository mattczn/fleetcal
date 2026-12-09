import React, { useEffect, useState } from "react";
import {
  View, Text, ScrollView, TouchableOpacity, Image, ActivityIndicator,
  Modal, Alert,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import WebView from "react-native-webview";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText, Plus, Trash2, X, Share2, UploadCloud, Pencil, AlertTriangle } from "lucide-react-native";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { fetchDocuments, getSignedUrl, deleteDocument, type LoadDocument } from "@/lib/api/documents";
import { UploadSheet } from "@/components/UploadSheet";
import { EditDocumentKindSheet } from "@/components/EditDocumentKindSheet";
import {
  subscribe as subscribeToUploadQueue,
  retryUpload,
  discardUpload,
  type PendingUpload,
} from "@/lib/uploadQueue";
import { useTheme } from "@/lib/ThemeProvider";

const txt = (weight: 500 | 600 | 700 | 800) => ({
  fontFamily:
    weight === 500 ? "PlusJakartaSans_500Medium"  :
    weight === 600 ? "PlusJakartaSans_600SemiBold" :
    weight === 700 ? "PlusJakartaSans_700Bold"     :
                     "PlusJakartaSans_800ExtraBold",
});

function kindTint(C: ReturnType<typeof useTheme>["C"]): Record<string, { bg: string; fg: string }> {
  return {
    bol:   { bg: C.blueBg, fg: C.blueInk },
    pod:   { bg: C.greenBg, fg: C.greenInk },
    scale: { bg: C.amberBg, fg: C.amberInk },
    other: { bg: C.borderSoft, fg: C.t2 },
  };
}

function fmtUploaded(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function fmtBytes(n?: number): string {
  if (!n) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function isImage(doc: LoadDocument): boolean {
  return (doc.mimeType ?? "").startsWith("image/")
    || /\.(jpg|jpeg|png|webp|heic)$/i.test(doc.fileName);
}

/**
 * Download the document to the cache directory and hand it to the OS
 * share sheet. Sharing on iOS / Android needs a `file://` URI, not a
 * remote URL — we can't pass the signed URL straight through.
 */
async function shareDocument(url: string, doc: LoadDocument): Promise<void> {
  try {
    if (!(await Sharing.isAvailableAsync())) {
      Alert.alert("Sharing not available", "This device can't share files.");
      return;
    }
    const safeName = (doc.fileName || "document").replace(/[^A-Za-z0-9._-]/g, "_");
    const dest = (FileSystem.cacheDirectory ?? "") + safeName;
    const { uri } = await FileSystem.downloadAsync(url, dest);
    await Sharing.shareAsync(uri, {
      mimeType: doc.mimeType,
      UTI:      doc.mimeType === "application/pdf" ? "com.adobe.pdf" : undefined,
    });
  } catch (err) {
    Alert.alert("Couldn't share", err instanceof Error ? err.message : "Unknown error");
  }
}

function DocumentRow({ doc, onPress, onEdit, onDelete }: { doc: LoadDocument; onPress: () => void; onEdit: () => void; onDelete: () => void }) {
  const { C, SHADOW, ACCENT } = useTheme();
  const KIND_TINT = kindTint(C);
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  const tint = KIND_TINT[doc.kind] ?? KIND_TINT.other;

  React.useEffect(() => {
    if (isImage(doc)) {
      getSignedUrl(doc.id, 3600).then(setThumbUrl);
    }
  }, [doc.storagePath, doc]);

  return (
    <TouchableOpacity onPress={onPress} activeOpacity={0.7}
      style={{
        flexDirection: "row",
        gap: 12,
        backgroundColor: C.surface,
        borderRadius: 14,
        padding: 12,
        marginBottom: 10,
        borderWidth: 1, borderColor: C.border,
      }}
    >
      {isImage(doc) && thumbUrl ? (
        <Image source={{ uri: thumbUrl }} style={{ width: 56, height: 56, borderRadius: 10 }} />
      ) : (
        <View style={{ width: 56, height: 56, borderRadius: 10, backgroundColor: C.borderSoft, alignItems: "center", justifyContent: "center" }}>
          <FileText size={22} color={C.t3} strokeWidth={2.2} />
        </View>
      )}

      <View style={{ flex: 1, justifyContent: "center" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 4 }}>
          <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: tint.bg }}>
            <Text style={[txt(800), { fontSize: 10, color: tint.fg, letterSpacing: 0.4 }]}>
              {doc.kind.toUpperCase()}
            </Text>
          </View>
        </View>
        <Text style={[txt(700), { fontSize: 14, color: C.t1 }]} numberOfLines={1}>
          {doc.fileName}
        </Text>
        <Text style={[txt(500), { fontSize: 12, color: C.t3, marginTop: 1 }]}>
          {fmtUploaded(doc.uploadedAt)}{doc.sizeBytes ? ` · ${fmtBytes(doc.sizeBytes)}` : ""}
        </Text>
      </View>

      <TouchableOpacity onPress={onEdit} hitSlop={10}
        style={{ alignItems: "center", justifyContent: "center", paddingHorizontal: 4 }}>
        <Pencil size={16} color={C.t3} strokeWidth={2.2} />
      </TouchableOpacity>
      <TouchableOpacity onPress={onDelete} hitSlop={10}
        style={{ alignItems: "center", justifyContent: "center", paddingHorizontal: 4 }}>
        <Trash2 size={16} color={C.t4} strokeWidth={2.2} />
      </TouchableOpacity>
    </TouchableOpacity>
  );
}

function ViewerModal({ doc, visible, onClose }: { doc: LoadDocument | null; visible: boolean; onClose: () => void }) {
  const { C, SHADOW, ACCENT } = useTheme();
  const [url, setUrl] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const insets = useSafeAreaInsets();

  React.useEffect(() => {
    if (visible && doc) {
      setUrl(null);
      getSignedUrl(doc.id, 3600).then(setUrl);
    }
  }, [visible, doc]);

  if (!doc) return null;

  return (
    <Modal visible={visible} animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: "#000000" }}>
        <View style={{ paddingTop: insets.top, flex: 1 }}>
          <View style={{
            flexDirection: "row", alignItems: "center", paddingHorizontal: 14,
            paddingTop: 8, paddingBottom: 12, gap: 12,
          }}>
            <TouchableOpacity onPress={onClose} hitSlop={14}
              style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: "rgba(255,255,255,0.18)", alignItems: "center", justifyContent: "center" }}>
              <X size={20} color="#ffffff" strokeWidth={2.4} />
            </TouchableOpacity>
            <View style={{ flex: 1 }}>
              <Text style={[txt(800), { fontSize: 14, color: "#ffffff" }]} numberOfLines={1}>{doc.fileName}</Text>
              <Text style={[txt(500), { fontSize: 11, color: "rgba(255,255,255,0.55)" }]}>
                {fmtUploaded(doc.uploadedAt)}
              </Text>
            </View>
            <TouchableOpacity
              onPress={async () => {
                if (!url || sharing) return;
                setSharing(true);
                try { await shareDocument(url, doc); }
                finally { setSharing(false); }
              }}
              hitSlop={14}
              disabled={!url || sharing}
              style={{
                width: 40, height: 40, borderRadius: 20,
                backgroundColor: "rgba(255,255,255,0.18)",
                alignItems: "center", justifyContent: "center",
                opacity: url && !sharing ? 1 : 0.5,
              }}
            >
              {sharing
                ? <ActivityIndicator color="#ffffff" />
                : <Share2 size={18} color="#ffffff" strokeWidth={2.4} />}
            </TouchableOpacity>
          </View>

          <View style={{ flex: 1, padding: 0 }}>
            {!url ? (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
                <ActivityIndicator color="#ffffff" />
              </View>
            ) : isImage(doc) ? (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 12 }}>
                <Image source={{ uri: url }} style={{ width: "100%", height: "100%" }} resizeMode="contain" />
              </View>
            ) : (
              <WebView
                source={{ uri: url }}
                style={{ flex: 1, backgroundColor: "#000000" }}
                originWhitelist={["*"]}
                startInLoadingState
                renderLoading={() => (
                  <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "#000000" }}>
                    <ActivityIndicator color="#ffffff" />
                  </View>
                )}
              />
            )}
          </View>
        </View>
      </View>
    </Modal>
  );
}

interface Props {
  eventId:        string;
  orgId:          string;
  driverId:       number;
  driverName:     string;
  loadNum?:       string;
  uploadVisible:  boolean;
  setUploadVisible: (v: boolean) => void;
  width:          number;
}

/**
 * Inline documents tab for the load detail screen — list, view, delete, upload.
 * Width is passed in so it can sit inside a horizontal paged ScrollView.
 */
export function DocumentsView({
  eventId, orgId, driverId, driverName, loadNum,
  uploadVisible, setUploadVisible,
  width,
}: Props) {
  const { C, SHADOW, ACCENT } = useTheme();
  const queryClient = useQueryClient();
  const [viewerDoc, setViewerDoc] = useState<LoadDocument | null>(null);
  // Per-row edit: kind-only. Filename is server-controlled (auto-named
  // at upload), so no rename UI — just a kind picker.
  const [editDoc, setEditDoc] = useState<LoadDocument | null>(null);

  const { data: docs = [], refetch, isLoading } = useQuery({
    queryKey: ["documents", eventId],
    queryFn:  () => fetchDocuments(eventId, orgId),
  });

  // Pending uploads for THIS load. The queue is global; filter to
  // entries that target this eventId so each load detail only shows
  // its own pending count.
  const [pendingForLoad, setPendingForLoad] = useState<PendingUpload[]>([]);
  useEffect(() => {
    return subscribeToUploadQueue(queue => {
      setPendingForLoad(queue.filter(e => e.eventId === eventId));
    });
  }, [eventId]);

  const retrying = pendingForLoad.filter(e => !e.failed);
  const failed   = pendingForLoad.filter(e => e.failed);

  function handleDiscard(entry: PendingUpload) {
    Alert.alert("Remove upload?", `${entry.fileName} hasn't been uploaded. Removing it deletes the saved copy.`, [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => { void discardUpload(entry.id); } },
    ]);
  }

  function handleDelete(doc: LoadDocument) {
    Alert.alert("Delete document?", `Remove ${doc.fileName}?`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete", style: "destructive",
        onPress: async () => {
          await deleteDocument(doc, orgId, driverName);
          queryClient.invalidateQueries({ queryKey: ["documents", eventId] });
        },
      },
    ]);
  }

  return (
    <View style={{ width, flex: 1 }}>
      <ScrollView style={{ flex: 1, backgroundColor: C.bg }} contentContainerStyle={{ padding: 16, paddingBottom: 120 }}>
        <TouchableOpacity onPress={() => setUploadVisible(true)} activeOpacity={0.85}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            paddingVertical: 16,
            borderRadius: 16,
            backgroundColor: ACCENT,
            shadowColor: ACCENT, shadowOpacity: 0.35, shadowRadius: 14, shadowOffset: { width: 0, height: 6 },
            marginBottom: 18,
          }}>
          <Plus size={16} color="#ffffff" strokeWidth={2.6} />
          <Text style={[txt(800), { fontSize: 14, color: "#ffffff", letterSpacing: 0.3 }]}>
            Add Document
          </Text>
        </TouchableOpacity>

        {failed.map(entry => (
          <View key={entry.id} style={{
            padding: 12,
            borderRadius: 12,
            backgroundColor: C.redBg,
            borderWidth: 1,
            borderColor: C.redBg,
            marginBottom: 10,
          }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <AlertTriangle size={16} color={C.redInk} strokeWidth={2.4} />
              <View style={{ flex: 1 }}>
                <Text style={[txt(700), { fontSize: 13, color: C.redInk }]} numberOfLines={1}>
                  Couldn&apos;t upload {entry.fileName}
                </Text>
                {!!entry.lastError && (
                  <Text style={[txt(500), { fontSize: 11, color: C.redInk, marginTop: 1 }]}>
                    {entry.lastError}
                  </Text>
                )}
              </View>
            </View>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 18, marginTop: 8 }}>
              <TouchableOpacity onPress={() => handleDiscard(entry)} hitSlop={8}>
                <Text style={[txt(700), { fontSize: 13, color: C.redInk }]}>Remove</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => { void retryUpload(entry.id); }} hitSlop={8}>
                <Text style={[txt(800), { fontSize: 13, color: C.redInk }]}>Retry</Text>
              </TouchableOpacity>
            </View>
          </View>
        ))}

        {retrying.length > 0 && (
          <View style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            padding: 12,
            borderRadius: 12,
            backgroundColor: C.amberBg,
            borderWidth: 1,
            borderColor: C.amberBg,
            marginBottom: 14,
          }}>
            <UploadCloud size={16} color={C.amberInk} strokeWidth={2.4} />
            <View style={{ flex: 1 }}>
              <Text style={[txt(700), { fontSize: 13, color: C.amberInk }]}>
                {retrying.length} pending upload{retrying.length === 1 ? "" : "s"}
              </Text>
              <Text style={[txt(500), { fontSize: 11, color: C.amberInk, marginTop: 1 }]}>
                Retrying automatically — keep the app open on a good signal
              </Text>
            </View>
          </View>
        )}

        <Text style={[txt(800), { fontSize: 11, letterSpacing: 1.1, color: C.t3, textTransform: "uppercase", marginBottom: 10 }]}>
          Uploaded · {docs.length}
        </Text>

        {isLoading ? (
          <View style={{ paddingVertical: 30, alignItems: "center" }}>
            <ActivityIndicator color={ACCENT} />
          </View>
        ) : docs.length === 0 ? (
          <View style={{ paddingVertical: 40, alignItems: "center" }}>
            <View style={{ width: 64, height: 64, borderRadius: 32, backgroundColor: C.blueBg, alignItems: "center", justifyContent: "center", marginBottom: 12 }}>
              <FileText size={26} color={ACCENT} strokeWidth={2} />
            </View>
            <Text style={[txt(700), { fontSize: 15, color: C.t2, textAlign: "center" }]}>
              No documents yet
            </Text>
            <Text style={[txt(500), { fontSize: 13, color: C.t4, marginTop: 4, textAlign: "center" }]}>
              Add a BOL, POD, or any other paperwork
            </Text>
          </View>
        ) : (
          docs.map((doc) => (
            <DocumentRow
              key={doc.id}
              doc={doc}
              onPress={() => setViewerDoc(doc)}
              onEdit={() => setEditDoc(doc)}
              onDelete={() => handleDelete(doc)}
            />
          ))
        )}
      </ScrollView>

      <UploadSheet
        eventId={eventId}
        loadNum={loadNum}
        orgId={orgId}
        driverId={driverId}
        driverName={driverName}
        visible={uploadVisible}
        onClose={() => setUploadVisible(false)}
        onUploaded={() => {
          refetch();
          queryClient.invalidateQueries({ queryKey: ["documents", eventId] });
        }}
      />

      <EditDocumentKindSheet
        doc={editDoc}
        orgId={orgId}
        visible={!!editDoc}
        onClose={() => setEditDoc(null)}
        onUpdated={() => {
          queryClient.invalidateQueries({ queryKey: ["documents", eventId] });
        }}
      />

      <ViewerModal
        doc={viewerDoc}
        visible={!!viewerDoc}
        onClose={() => setViewerDoc(null)}
      />
    </View>
  );
}
