import { API_BASE } from "../services/config";
import { authHeaders, notifySessionExpired } from "../context/AppContext";
import type { Photo } from "../types";
import { watermarkPhoto } from "./watermark";

const DEFAULT_LABEL: Record<string, string> = {
  qc: "QC Evidence", snags: "Snag Photo", progress: "Progress Photo", dpr: "DPR Photo", drawings: "", caseStudies: "Case Study"
};

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

export type PhotoType = "snags" | "qc" | "progress" | "drawings" | "dpr" | "caseStudies";

/** The fast, local-only half of a photo pick: watermark (date+GPS burned in
 *  for a real site photo) or just read the raw bytes (drawings) — no
 *  network involved, so this resolves in well under a second regardless of
 *  connection quality. Callers that want to show the photo immediately and
 *  upload it in the background (see PhotoGroupUploader) call this alone
 *  first, then `uploadDataUrl` separately without making the UI wait on it. */
export async function prepareLocalPhoto(file: File, type: PhotoType, label?: string): Promise<string> {
  const isSitePhoto = type !== "drawings" && file.type.startsWith("image/");
  return isSitePhoto ? watermarkPhoto(file, label || DEFAULT_LABEL[type]) : fileToDataUrl(file);
}

/** The slow, network half: ships an already-prepared data URL to
 *  /api/photo (Cloudinary). Falls back to keeping the raw data URL locally
 *  if the call fails, same pattern as the rest of the app's
 *  optimistic-first approach. */
export async function uploadDataUrl(dataUrl: string, type: PhotoType): Promise<Photo> {
  try {
    const r = await fetch(API_BASE + "/api/photo", {
      method: "POST",
      // the token (when there is one) lets the server tell a signed-in user from an anonymous
      // public-form upload; with none (or an expired one) the upload is treated as anonymous
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({ dataUrl, type })
    });
    // A dead session (not a real rejection) — forcing the sign-in screen
    // here is what actually tells the user WHY this keeps failing, instead
    // of them retrying the exact same dead token over and over off a
    // generic "upload failed" toast.
    if (r.status === 401) notifySessionExpired();
    const j = await r.json();
    if (j.url) return { url: j.url, publicId: j.publicId || null };
  } catch {}
  // Upload failed — the raw base64 data URL is kept so the photo still
  // shows in this session, but it's flagged `localOnly` so the caller can
  // warn the user instead of silently saving a huge inline string: that
  // string riding inside a record can push a later offline-save's
  // localStorage write (see AppContext.tsx's queueOps) over quota, which
  // is exactly how a submission went missing with no error shown before.
  return { url: dataUrl, publicId: null, localOnly: true };
}

/** Uploads to the existing /api/photo endpoint (Cloudinary) — prepare +
 *  upload in one call, for any caller that's fine waiting on the network
 *  (PhotoGroupUploader does the two halves separately instead so it can
 *  show the photo and let the form carry on before the upload finishes). */
export async function uploadPhoto(file: File, type: PhotoType, label?: string): Promise<Photo> {
  const dataUrl = await prepareLocalPhoto(file, type, label);
  return uploadDataUrl(dataUrl, type);
}
