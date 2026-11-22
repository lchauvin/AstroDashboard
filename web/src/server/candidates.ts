import "server-only";

import type { PlanCandidate } from "@/lib/planning/candidate";
import type { ListTarget } from "@/lib/telescopius";
import { findCatalog } from "./catalog";
import { loadTelescopiusObject } from "./telescopius";

/** A Telescopius list target as a plan candidate, with the catalog's class and size when it knows the object. */
export function fromList(t: ListTarget, listName: string): PlanCandidate {
  const cat = findCatalog(t.id, t.name);
  return {
    source: "telescopius",
    name: t.id,
    commonName: t.name !== t.id ? t.name : (cat?.commonName ?? null),
    ra: t.ra,
    dec: t.dec,
    sizeArcmin: t.sizeArcmin ?? cat?.majAxArcmin ?? null,
    paDeg: t.paDeg ?? cat?.paDeg ?? null,
    objectClass: cat?.objectClass ?? null,
    telescopiusId: t.id,
    aliases: [t.name, cat?.name, cat?.commonName].filter((x): x is string => !!x && x !== t.id),
    thumbUrl: t.thumbUrl,
    listName,
  };
}

/** A name looked up in the vendored catalog, then on Telescopius (name and all its IDs). */
export async function lookupCandidate(q: string): Promise<{ candidate: PlanCandidate | null; error: string | null }> {
  const name = q.trim().slice(0, 80);
  if (!name) return { candidate: null, error: null };
  const cat = findCatalog(name);
  if (cat) {
    return {
      candidate: {
        source: "catalog",
        name: cat.name,
        commonName: cat.commonName,
        ra: cat.ra,
        dec: cat.dec,
        sizeArcmin: cat.majAxArcmin,
        paDeg: cat.paDeg,
        objectClass: cat.objectClass,
        telescopiusId: null,
        aliases: name.toLowerCase() !== cat.name.toLowerCase() ? [name] : [],
        thumbUrl: null,
      },
      error: null,
    };
  }
  const t = await loadTelescopiusObject(name);
  const o = t?.object;
  if (o && o.ra != null && o.dec != null) {
    return {
      candidate: {
        source: "catalog",
        name: o.ids[0] ?? o.name,
        commonName: o.names[0] ?? (o.name !== o.ids[0] ? o.name : null),
        ra: o.ra,
        dec: o.dec,
        sizeArcmin: o.majArcmin,
        paDeg: o.paDeg,
        objectClass: null,
        telescopiusId: o.id,
        aliases: [...o.ids.slice(1), ...o.names].slice(0, 20),
        thumbUrl: o.thumbUrl,
      },
      error: null,
    };
  }
  return { candidate: null, error: t?.error ?? (t?.keySet === false ? "Not in the catalog (no Telescopius key to search further)." : `Nothing found for “${name}”.`) };
}
