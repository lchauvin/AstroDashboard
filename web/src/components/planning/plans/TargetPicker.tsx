"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";

import { Marks } from "@/components/ui";
import { formatDec, formatRa } from "@/lib/astro/coordinates";
import type { PlanCandidate } from "@/lib/planning/candidate";
import { parseDec, parseRa } from "@/lib/planning/coords";
import styles from "./plans.module.css";
import { planRequest } from "./usePlanSave";

type Tab = "lists" | "search" | "manual";
const squash = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * New plan: pick the target from your Telescopius lists, look it up by name (catalog, then Telescopius),
 * or type it in; check the details, optionally set the start date, and create the plan.
 */
export function TargetPicker({
  listed,
  listsError,
  planned,
  initial,
  initialError,
}: {
  listed: PlanCandidate[];
  listsError: string | null;
  /** Squashed names already planned, to flag duplicates. */
  planned: string[];
  initial: PlanCandidate | null;
  initialError: string | null;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>(initial ? "search" : listed.length ? "lists" : "search");
  const [filter, setFilter] = useState("");
  const [query, setQuery] = useState(initial?.name ?? "");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(initialError);
  const [chosen, setChosen] = useState<PlanCandidate | null>(initial);
  const [name, setName] = useState(initial?.name ?? "");
  const [common, setCommon] = useState(initial?.commonName ?? "");
  const [ra, setRa] = useState(initial ? formatRa(initial.ra) : "");
  const [dec, setDec] = useState(initial ? formatDec(initial.dec) : "");
  const [start, setStart] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const plannedSet = useMemo(() => new Set(planned), [planned]);

  const choose = (c: PlanCandidate | null) => {
    setChosen(c);
    setName(c?.name ?? "");
    setCommon(c?.commonName ?? "");
    setRa(c ? formatRa(c.ra) : "");
    setDec(c ? formatDec(c.dec) : "");
    setError(null);
  };
  const search = async () => {
    if (!query.trim()) return;
    setSearching(true);
    setSearchError(null);
    try {
      const r = await fetch(`/api/plans/lookup?q=${encodeURIComponent(query.trim())}`).then((x) => x.json());
      if (r.candidate) choose(r.candidate);
      else {
        choose(null);
        setSearchError(r.error ?? "Nothing found.");
      }
    } catch (e) {
      setSearchError(e instanceof Error ? e.message : String(e));
    } finally {
      setSearching(false);
    }
  };
  const create = async () => {
    const r = parseRa(ra);
    const d = parseDec(dec);
    if (!name.trim()) return setError("Give the plan a name (the catalog ID, ideally).");
    if (r == null || d == null) return setError("Could not read the coordinates (e.g. RA 05 35 17 or 83.82, Dec −05 23 28).");
    setBusy(true);
    setError(null);
    try {
      const moved = chosen && (Math.abs(chosen.ra - r) > 1e-3 || Math.abs(chosen.dec - d) > 1e-3);
      const res = await planRequest("/engine/api/plans", "POST", {
        name: name.trim(),
        commonName: common.trim() || null,
        ra: r,
        dec: d,
        source: tab === "manual" || !chosen ? "manual" : chosen.source,
        telescopiusId: chosen?.telescopiusId ?? null,
        sizeArcmin: chosen?.sizeArcmin ?? null,
        paDeg: chosen?.paDeg ?? null,
        objectClass: chosen?.objectClass ?? null,
        aliases: chosen && !moved ? chosen.aliases : [],
        startDate: start || null,
      });
      router.push(`/planning/plans/${res.plan.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  const f = squash(filter);
  const shownList = f ? listed.filter((c) => squash(`${c.name} ${c.commonName ?? ""} ${c.listName ?? ""}`).includes(f)) : listed;
  const isPlanned = (c: Pick<PlanCandidate, "name" | "commonName">) => plannedSet.has(squash(c.name)) || (!!c.commonName && plannedSet.has(squash(c.commonName)));
  const showForm = tab === "manual" || chosen;

  return (
    <div>
      <div className={styles.tabs} role="tablist">
        {(
          [
            ["lists", `Telescopius lists (${listed.length})`],
            ["search", "Search by name"],
            ["manual", "Enter by hand"],
          ] as const
        ).map(([t, label]) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            className={`${styles.tab} ${tab === t ? styles.tabActive : ""}`}
            onClick={() => {
              setTab(t);
              if (t === "manual") choose(null);
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "lists" ? (
        <div>
          {listed.length ? (
            <>
              <input className={styles.input} style={{ width: "100%", maxWidth: 420, marginBottom: 10 }} placeholder="Filter by name or list…" value={filter} onChange={(e) => setFilter(e.target.value)} />
              <div className={styles.pickList}>
                {shownList.map((c) => (
                  <button key={`${c.listName}-${c.name}`} type="button" className={`${styles.pickRow} ${chosen?.name === c.name ? styles.pickChosen : ""}`} onClick={() => choose(c)}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {c.thumbUrl ? <img src={c.thumbUrl} alt="" loading="lazy" /> : <span style={{ width: 40 }} />}
                    <span className={styles.pickMain}>
                      <b style={{ fontWeight: 500 }}>{c.name}</b>
                      {c.commonName ? ` · ${c.commonName}` : ""}
                      <div className={styles.sub}>
                        {c.listName}
                        {c.sizeArcmin ? ` · ${Math.round(c.sizeArcmin)}′` : ""} · {formatRa(c.ra)} {formatDec(c.dec)}
                      </div>
                    </span>
                    {isPlanned(c) ? <span className={styles.status}>planned</span> : null}
                  </button>
                ))}
                {!shownList.length ? <p className={styles.muted} style={{ padding: 12, margin: 0 }}>No match.</p> : null}
              </div>
            </>
          ) : (
            <p className={styles.muted}>{listsError ? `Telescopius: ${listsError}` : "No Telescopius list (set TELESCOPIUS_API_KEY in .env, or use the other tabs)."}</p>
          )}
        </div>
      ) : null}

      {tab === "search" ? (
        <div className={styles.row}>
          <label className={styles.field} style={{ flex: "1 1 280px", maxWidth: 420 }}>
            <span>Catalog ID or name</span>
            <input className={styles.input} value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && search()} placeholder="NGC 7000, Sh2-240, Heart Nebula…" autoFocus />
          </label>
          <button type="button" className="button" onClick={search} disabled={searching || !query.trim()}>
            {searching ? "Searching…" : "Look up"}
          </button>
          {searchError ? <span className={styles.error}>{searchError}</span> : null}
        </div>
      ) : null}

      {showForm ? (
        <div className={`framed ${styles.preview}`}>
          <Marks />
          {chosen && tab !== "manual" ? (
            <p className={styles.note} style={{ marginTop: 0, marginBottom: 12 }}>
              {chosen.source === "telescopius" ? `From your list ${chosen.listName ?? ""}` : chosen.telescopiusId ? "Found on Telescopius" : "Found in the catalog"}
              {chosen.sizeArcmin ? ` · ${Math.round(chosen.sizeArcmin)}′` : ""}
              {chosen.objectClass ? ` · ${chosen.objectClass}` : ""}. Check the details, then create the plan.
              {isPlanned(chosen) ? " You already have a plan for this target." : ""}
            </p>
          ) : (
            <p className={styles.note} style={{ marginTop: 0, marginBottom: 12 }}>
              Any target, even one no catalog knows: RA in hours (05 35 17, 5h35m17s) or degrees (83.82), Dec in degrees.
            </p>
          )}
          <div className={styles.row}>
            <label className={styles.field}>
              <span>Name / catalog ID</span>
              <input className={styles.input} value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className={styles.field}>
              <span>Common name</span>
              <input className={styles.input} value={common} onChange={(e) => setCommon(e.target.value)} />
            </label>
            <label className={styles.field}>
              <span>RA</span>
              <input className={styles.input} value={ra} onChange={(e) => setRa(e.target.value)} style={{ fontFamily: "var(--font-mono)" }} placeholder="05 35 17.3" />
            </label>
            <label className={styles.field}>
              <span>Dec</span>
              <input className={styles.input} value={dec} onChange={(e) => setDec(e.target.value)} style={{ fontFamily: "var(--font-mono)" }} placeholder="−05 23 28" />
            </label>
            <label className={styles.field}>
              <span>Start date (optional)</span>
              <input type="date" className={styles.input} value={start} onChange={(e) => setStart(e.target.value)} />
            </label>
            <button type="button" className="button button-primary" onClick={create} disabled={busy}>
              {busy ? "Creating…" : "Create plan"}
            </button>
          </div>
          {error ? <p className={styles.error}>{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
