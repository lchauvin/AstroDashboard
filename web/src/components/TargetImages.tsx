"use client";

import { ImageGallery, engineRequest, type GalleryApi, type GalleryImage } from "./ImageGallery";

type Res = { images: GalleryImage[] };

/** A Library target's images, stored in the engine's var/targets/ (never in the data root). */
export function TargetImages({ revId, images }: { revId: string; images: GalleryImage[] }) {
  const base = `/engine/api/revisions/${encodeURIComponent(revId)}/images`;
  const api: GalleryApi = {
    src: (img) => `${base}/${img.file}`,
    upload: async (f) => (await engineRequest<Res>(base, "POST", undefined, f)).images,
    caption: async (img, text) => (await engineRequest<Res>(`${base}/${img.id}`, "PUT", { caption: text })).images,
    remove: async (img) => (await engineRequest<Res>(`${base}/${img.id}`, "DELETE")).images,
  };
  return <ImageGallery initial={images} api={api} alt="Target image" />;
}
