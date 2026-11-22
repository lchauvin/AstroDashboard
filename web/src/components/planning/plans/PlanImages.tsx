"use client";

import { ImagePlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { imageUrl, type PlanImage, type TargetPlanDoc } from "@/lib/planning/planDoc";
import styles from "./plans.module.css";
import { planRequest } from "./usePlanSave";

const MAX_BYTES = 15 * 1024 * 1024;
const TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** Reference images: drop, paste (Ctrl+V anywhere on the page) or choose; captions; a lightbox. Stored in the engine's var/. */
export function PlanImages({ plan }: { plan: TargetPlanDoc }) {
  const [images, setImages] = useState<PlanImage[]>(plan.images);
  const [busy, setBusy] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [open, setOpen] = useState<PlanImage | null>(null);
  const input = useRef<HTMLInputElement>(null);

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
      try {
        const r = await planRequest(`/engine/api/plans/${plan.id}/images`, "POST", undefined, f);
        setImages(r.plan.images);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy((n) => n - 1);
      }
    }
  };

  // Paste an image from the clipboard anywhere on the page (not while typing in a field).
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const el = document.activeElement;
      if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT")) return;
      const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
      if (files.length) {
        e.preventDefault();
        void upload(files);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan.id]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const caption = async (img: PlanImage, text: string) => {
    if ((img.caption ?? "") === text.trim()) return;
    try {
      const r = await planRequest(`/engine/api/plans/${plan.id}`, "PUT", { images: images.map((i) => (i.id === img.id ? { ...i, caption: text } : i)) });
      setImages(r.plan.images);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const remove = async (img: PlanImage) => {
    if (!window.confirm("Remove this image?")) return;
    try {
      const r = await planRequest(`/engine/api/plans/${plan.id}/images/${img.id}`, "DELETE");
      setImages(r.plan.images);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div>
      <div className={styles.images}>
        {images.map((img) => (
          <div key={img.id} className={styles.imageCard}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={imageUrl(plan.id, img.file)} alt={img.caption ?? "Plan image"} loading="lazy" onClick={() => setOpen(img)} />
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
          <img src={imageUrl(plan.id, open.file)} alt={open.caption ?? "Plan image"} />
          {open.caption ? <span>{open.caption}</span> : null}
        </div>
      ) : null}
    </div>
  );
}
