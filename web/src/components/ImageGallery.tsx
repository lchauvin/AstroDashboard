"use client";

import { ImagePlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import styles from "./planning/plans/plans.module.css";

export type GalleryImage = { id: string; file: string; caption: string | null };

const MAX_BYTES = 15 * 1024 * 1024;
const TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** Each call returns the images as they now stand. */
export type GalleryApi = {
  src: (img: GalleryImage) => string;
  upload: (file: File) => Promise<GalleryImage[]>;
  caption: (img: GalleryImage, text: string, all: GalleryImage[]) => Promise<GalleryImage[]>;
  remove: (img: GalleryImage) => Promise<GalleryImage[]>;
};

/**
 * Reference images: drop, paste (Ctrl+V anywhere on the page, not in a field) or choose; captions; a lightbox.
 * The files are copied into the engine's var/ folder, so the originals can be deleted.
 */
export function ImageGallery({ initial, api, alt }: { initial: GalleryImage[]; api: GalleryApi; alt: string }) {
  const [images, setImages] = useState<GalleryImage[]>(initial);
  const [busy, setBusy] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [open, setOpen] = useState<GalleryImage | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const apiRef = useRef(api);
  apiRef.current = api;

  const run = async (fn: () => Promise<GalleryImage[]>) => {
    try {
      setImages(await fn());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const upload = async (files: File[]) => {
    setError(null);
    for (const f of files) {
      if (!TYPES.includes(f.type)) {
        setError(`${f.name || "That file"}: only PNG, JPEG, GIF and WebP images.`);
        continue;
      }
      if (f.size > MAX_BYTES) {
        setError(`${f.name}: larger than 15 MB.`);
        continue;
      }
      setBusy((n) => n + 1);
      await run(() => apiRef.current.upload(f));
      setBusy((n) => n - 1);
    }
  };
  const uploadRef = useRef(upload);
  uploadRef.current = upload;

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const el = document.activeElement;
      if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT")) return;
      const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
      if (files.length) {
        e.preventDefault();
        void uploadRef.current(files);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const caption = (img: GalleryImage, text: string) => {
    if ((img.caption ?? "") === text.trim()) return;
    void run(() => api.caption(img, text, images));
  };
  const remove = (img: GalleryImage) => {
    if (!window.confirm("Remove this image?")) return;
    void run(() => api.remove(img));
  };

  return (
    <div>
      <div className={styles.images}>
        {images.map((img) => (
          <div key={img.id} className={styles.imageCard}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={api.src(img)} alt={img.caption ?? alt} loading="lazy" onClick={() => setOpen(img)} />
            <input className={styles.input} defaultValue={img.caption ?? ""} placeholder="Caption" onBlur={(e) => caption(img, e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
            <button type="button" className={`${styles.linkButton} ${styles.danger}`} style={{ alignSelf: "flex-start" }} onClick={() => remove(img)}>
              Remove
            </button>
          </div>
        ))}
        <div
          role="button"
          tabIndex={0}
          className={`${styles.drop} ${over ? styles.dropActive : ""}`}
          onClick={() => input.current?.click()}
          onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            void upload([...e.dataTransfer.files]);
          }}
        >
          <ImagePlus size={22} strokeWidth={1.5} aria-hidden />
          {busy ? "Uploading…" : "Drop images here, paste with Ctrl+V, or click to choose"}
          <span className={styles.sub}>PNG, JPEG, GIF, WebP · 15 MB each</span>
        </div>
      </div>
      <input
        ref={input}
        type="file"
        accept={TYPES.join(",")}
        multiple
        hidden
        onChange={(e) => {
          void upload([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
      {error ? <p className={styles.error}>{error}</p> : null}
      {open ? (
        <div className={styles.lightbox} onClick={() => setOpen(null)} role="dialog" aria-label={open.caption ?? "Image"}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={api.src(open)} alt={open.caption ?? alt} />
          {open.caption ? <span>{open.caption}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

/** JSON (or raw body) request to the engine; throws the engine's message. */
export async function engineRequest<T>(url: string, method: string, body?: unknown, raw?: BodyInit): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: raw ? undefined : { "Content-Type": "application/json" },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const d = data?.detail;
    throw new Error(typeof d === "string" ? d : typeof d?.message === "string" ? d.message : `Error ${res.status}`);
  }
  return data as T;
}
