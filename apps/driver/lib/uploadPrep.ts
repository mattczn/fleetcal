/**
 * Turning picked / captured images into upload-ready files: compression,
 * multi-page PDF assembly, and display filenames. Shared by UploadSheet
 * and the Android camera-recovery path (lib/cameraRecovery.ts), which
 * has to finish an upload after the sheet that started it is gone.
 */
import * as FileSystem from "expo-file-system/legacy";
import * as ImageManipulator from "expo-image-manipulator";
import * as Print from "expo-print";
import type { DocumentKind } from "@/lib/api/documents";

export const MAX_TOTAL_BYTES = 3 * 1024 * 1024; // 3 MB final upload cap

async function fileSize(uri: string): Promise<number> {
  const info = await FileSystem.getInfoAsync(uri);
  return info.exists && "size" in info ? (info.size ?? 0) : 0;
}

/**
 * Compress an image to fit under `targetBytes`.
 * Resizes to `maxWidth` first, then steps quality down until small enough.
 * Always re-encodes to JPEG — smaller than HEIC/PNG for photos.
 */
export async function compressImage(
  uri: string,
  opts: { targetBytes: number; maxWidth: number; force?: boolean } = {
    targetBytes: MAX_TOTAL_BYTES, maxWidth: 2000,
  },
): Promise<{ uri: string; mimeType: string }> {
  if (!opts.force) {
    const initial = await fileSize(uri);
    if (initial > 0 && initial <= opts.targetBytes) {
      return { uri, mimeType: "image/jpeg" };
    }
  }
  const qualities = [0.7, 0.55, 0.4, 0.3, 0.2];
  let result = uri;
  for (const q of qualities) {
    const out = await ImageManipulator.manipulateAsync(
      uri,
      [{ resize: { width: opts.maxWidth } }],
      { compress: q, format: ImageManipulator.SaveFormat.JPEG },
    );
    result = out.uri;
    const size = await fileSize(result);
    if (size > 0 && size <= opts.targetBytes) break;
  }
  return { uri: result, mimeType: "image/jpeg" };
}

/** Compress an image bound for a multi-page PDF — divides the 3MB cap by page count. */
async function compressForPdfPage(uri: string, pageCount: number): Promise<{ uri: string; mimeType: string }> {
  const perPageBytes = Math.max(Math.floor(MAX_TOTAL_BYTES / Math.max(pageCount, 1)) - 50_000, 200_000);
  return compressImage(uri, { targetBytes: perPageBytes, maxWidth: 1600, force: true });
}

/** Combine page images into one letter-size PDF. Returns the PDF's URI. */
export async function imagesToPdf(imageUris: string[]): Promise<string> {
  // Compress each page first so the resulting PDF stays under the cap.
  // Inline as base64 data URL — file:// URIs aren't resolved when the PDF renders.
  const dataUrls = await Promise.all(
    imageUris.map(async (uri) => {
      const compressed = await compressForPdfPage(uri, imageUris.length);
      const b64 = await FileSystem.readAsStringAsync(compressed.uri, { encoding: "base64" });
      return `data:image/jpeg;base64,${b64}`;
    }),
  );
  const pages = dataUrls
    .map((url, i) =>
      `<div class="page${i < dataUrls.length - 1 ? " break" : ""}">` +
      `<img src="${url}" />` +
      `</div>`
    )
    .join("");
  const html =
    `<html><head><style>` +
      `@page { margin: 0; size: letter; }` +
      `html, body { margin: 0; padding: 0; height: 100%; }` +
      `.page { width: 100vw; height: 100vh; display: flex; align-items: center; justify-content: center; overflow: hidden; }` +
      `.break { page-break-after: always; }` +
      `img { max-width: 100%; max-height: 100%; width: auto; height: auto; object-fit: contain; display: block; }` +
    `</style></head><body>${pages}</body></html>`;
  const { uri } = await Print.printToFileAsync({ html });
  return uri;
}

export function buildFileName(kind: DocumentKind, loadNum: string | undefined, suffix: string, ext: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "");
  // Filename is just for display — storage path adds its own uniqueness, so we
  // keep the visible name short. Optional suffix is only used when it adds info
  // beyond the kind (e.g. carrying a Files-app filename forward).
  const parts = [kind.toUpperCase(), loadNum ? safe(loadNum) : "", suffix && safe(suffix)].filter(Boolean);
  return `${parts.join("_")}.${ext}`;
}

const EXT_BY_MIME: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg":      "jpg",
  "image/png":       "png",
  "image/webp":      "webp",
  "image/heic":      "heic",
  "image/heif":      "heif",
};

/**
 * File extension for a picked file. Android file providers often hand
 * back names with no extension ("1000012345", "document"); splitting on
 * "." then returned the whole name as the "extension", and the server
 * stored files like POD_123_document.document. Fall back to the MIME type.
 */
export function extensionFor(name: string | null | undefined, mimeType: string | null | undefined): string {
  const dot = name ? name.lastIndexOf(".") : -1;
  if (name && dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toLowerCase();
    if (/^[a-z0-9]{1,5}$/.test(ext)) return ext;
  }
  return EXT_BY_MIME[(mimeType ?? "").toLowerCase()] ?? "bin";
}

/** Name without its extension, using the same rules as extensionFor. */
export function baseNameFor(name: string, mimeType: string | null | undefined): string {
  const ext = extensionFor(name, mimeType);
  return name.toLowerCase().endsWith(`.${ext}`) ? name.slice(0, -(ext.length + 1)) : name;
}
