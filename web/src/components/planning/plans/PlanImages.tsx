"use client";

import { ImageGallery, type GalleryApi } from "@/components/ImageGallery";
import { imageUrl, type TargetPlanDoc } from "@/lib/planning/planDoc";
import { planRequest } from "./usePlanSave";

/** The plan's reference images, stored in the engine's var/plans/<id>/. */
export function PlanImages({ plan }: { plan: TargetPlanDoc }) {
  const base = `/engine/api/plans/${plan.id}`;
  const api: GalleryApi = {
    src: (img) => imageUrl(plan.id, img.file),
    upload: async (f) => (await planRequest(`${base}/images`, "POST", undefined, f)).plan.images,
    caption: async (img, text, all) => (await planRequest(base, "PUT", { images: all.map((i) => (i.id === img.id ? { ...i, caption: text } : i)) })).plan.images,
    remove: async (img) => (await planRequest(`${base}/images/${img.id}`, "DELETE")).plan.images,
  };
  return <ImageGallery initial={plan.images} api={api} alt="Plan image" />;
}
