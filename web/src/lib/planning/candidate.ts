/** A target picked for a new plan: from a Telescopius list, the catalog / a Telescopius search, or typed in. */
export type PlanCandidate = {
  source: "telescopius" | "catalog" | "manual";
  name: string;
  commonName: string | null;
  ra: number;
  dec: number;
  sizeArcmin: number | null;
  paDeg: number | null;
  objectClass: string | null;
  telescopiusId: string | null;
  aliases: string[];
  thumbUrl: string | null;
  /** The Telescopius list it came from. */
  listName?: string | null;
};
