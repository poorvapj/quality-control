import React, { useEffect, useRef, useState } from "react";
import { viewPhoto } from "../shared/photoViewer";
import { prepareLocalPhoto, uploadDataUrl } from "../shared/uploadPhoto";
import { thumbUrl } from "../shared/photoThumb";
import { useApp } from "../context/AppContext";
import type { Photo } from "../types";

function PhotoGroupUploader({ label, photos, onChange, optional }: { label: string; photos: Photo[]; onChange: (photos: Photo[]) => void; optional?: boolean }) {
  const { toast } = useApp();
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  // Only true during the quick local watermark/read step — the slow network
  // upload runs in the background below and never blocks this (or lets the
  // person keep filling the rest of the form, or submit, while it finishes).
  const [busy, setBusy] = useState(false);
  // Tracks placeholders still uploading in the background, by OBJECT
  // IDENTITY (not a field stamped onto the Photo itself) — purely a local
  // UI concern (shows the ⏳ overlay below), so there's zero risk of a
  // stray marker field ever riding into a saved record if someone submits
  // before an upload finishes.
  const [inFlight, setInFlight] = useState<Set<Photo>>(new Set());

  // Always-current mirrors so a background upload that resolves after the
  // user has since added/removed other photos in this same group merges
  // into the LATEST list instead of overwriting it with a stale one.
  const photosRef = useRef(photos);
  const onChangeRef = useRef(onChange);
  useEffect(() => { photosRef.current = photos; }, [photos]);
  useEffect(() => { onChangeRef.current = onChange; }, [onChange]);

  async function handleFiles(files: FileList | null) {
    if (!files || !files.length) return;
    setBusy(true);
    // The watermark/read step is local-only (no network) and fast — safe to
    // wait on so the placeholders below carry real, viewable images.
    const dataUrls = await Promise.all(Array.from(files).map((f) => prepareLocalPhoto(f, "dpr", label)));
    setBusy(false);
    const placeholders: Photo[] = dataUrls.map((dataUrl) => ({ url: dataUrl, publicId: null, localOnly: true }));
    // Update the ref synchronously, right here, not just via the
    // props-round-trip effect above — two picks fired back-to-back (e.g.
    // Camera then Gallery) can both reach this point before React re-renders
    // with the first one's result, and reading a not-yet-updated ref would
    // make the second call silently drop the first's photos.
    const withPlaceholders = [...photosRef.current, ...placeholders];
    photosRef.current = withPlaceholders;
    onChangeRef.current(withPlaceholders);
    setInFlight((s) => new Set([...s, ...placeholders]));

    // The actual Cloudinary upload — this is the slow, network-dependent
    // part. Runs in the background: the form is already usable (and
    // submittable, falling back to the local data URL same as any other
    // failed upload) the moment the placeholders above are in.
    placeholders.forEach(async (placeholder, i) => {
      const uploaded = await uploadDataUrl(dataUrls[i], "dpr");
      // Find-and-replace by the exact placeholder OBJECT against the
      // CURRENT list, not the one captured at pick time — the user may
      // have added/removed photos in this group while this upload was in
      // flight. Already removed by the user? Nothing to replace — drop it.
      const current = photosRef.current;
      const idx = current.indexOf(placeholder);
      setInFlight((s) => { const n = new Set(s); n.delete(placeholder); return n; });
      if (idx === -1) return;
      const next = [...current];
      next[idx] = uploaded;
      photosRef.current = next;
      onChangeRef.current(next);
      if (uploaded.localOnly) {
        toast("A photo upload failed — it's kept locally for now, but try re-uploading before you submit");
      }
    });
  }

  return (
    <div style={{ marginTop: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
        <label style={{ fontSize: 11, fontWeight: 700, color: "var(--text-main)" }}>{label}</label>
        {optional && <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>optional</span>}
      </div>
      {/* Two explicit pickers so the person chooses: Camera opens the camera
          straight away (capture), Gallery opens the photo library with
          multi-select. A single plain input leaves it to each phone's browser. */}
      <input ref={cameraRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={(e) => { handleFiles(e.target.files); e.target.value = ""; }} />
      <input ref={galleryRef} type="file" accept="image/*" multiple style={{ display: "none" }} onChange={(e) => { handleFiles(e.target.files); e.target.value = ""; }} />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {([
          { ref: cameraRef, icon: "📷", text: "Camera", title: "Take a photo with the camera" },
          { ref: galleryRef, icon: "🖼️", text: "Gallery", title: "Choose photos from the gallery" }
        ] as const).map((b) => (
          <button
            key={b.text}
            type="button"
            disabled={busy}
            onClick={() => b.ref.current?.click()}
            style={{
              width: 56,
              height: 56,
              borderRadius: 10,
              border: "1.5px dashed var(--border-strong)",
              background: "var(--bg-subtle)",
              color: "var(--text-muted)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 2,
              fontSize: 17,
              cursor: busy ? "default" : "pointer",
              flexShrink: 0
            }}
            title={busy ? "Uploading…" : b.title}
          >
            <span>{busy ? "…" : b.icon}</span>
            <span style={{ fontSize: 9, fontWeight: 700, lineHeight: 1 }}>{b.text}</span>
          </button>
        ))}
        {photos.map((p, i) => (
          <div key={i} style={{ position: "relative", width: 56, height: 56, flexShrink: 0 }}>
            <img
              className="photo-thumb"
              src={thumbUrl(p.url)}
              onClick={() => viewPhoto(p.url, photos.map((x) => x.url))}
              style={{ width: 56, height: 56, borderRadius: 10, objectFit: "cover", cursor: "pointer", border: "1px solid var(--border)" }}
            />
            {inFlight.has(p) && (
              <div
                title="Uploading in the background — safe to submit, it'll finish on its own"
                style={{ position: "absolute", inset: 0, borderRadius: 10, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontSize: 9, fontWeight: 700, pointerEvents: "none" }}
              >
                ⏳
              </div>
            )}
            <button
              type="button"
              onClick={() => { const next = photos.filter((_, pi) => pi !== i); photosRef.current = next; onChange(next); }}
              style={{ position: "absolute", top: -6, right: -6, width: 18, height: 18, borderRadius: 99, border: "none", background: "var(--color-fail)", color: "#fff", fontSize: 10, cursor: "pointer" }}
            >✕</button>
          </div>
        ))}
      </div>
    </div>
  );
}

export default React.memo(PhotoGroupUploader);
