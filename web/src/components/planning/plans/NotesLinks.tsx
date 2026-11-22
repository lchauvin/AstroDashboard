"use client";

import { useEffect, useRef, useState } from "react";

import type { PlanLink, TargetPlanDoc } from "@/lib/planning/planDoc";
import styles from "./plans.module.css";
import { planRequest } from "./usePlanSave";

const URL_RE = /(https?:\/\/[^\s<>"')\]]+)/g;

/** Plain text with its web addresses made clickable (nothing else is interpreted). */
function Linkified({ text }: { text: string }) {
  const parts = text.split(URL_RE);
  return (
    <>
      {parts.map((p, i) =>
        i % 2 ? (
          <a key={i} href={p} target="_blank" rel="noreferrer">
            {p}
          </a>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  );
}

/** Notes, saved as you type (a second after the last key), and readable with their links clickable. */
export function PlanNotes({ plan }: { plan: TargetPlanDoc }) {
  const [text, setText] = useState(plan.notes);
  const [state, setState] = useState<"saved" | "dirty" | "saving" | "error">("saved");
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(!plan.notes);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(text);
  latest.current = text;

  const flush = async () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setState("saving");
    try {
      await planRequest(`/engine/api/plans/${plan.id}`, "PUT", { notes: latest.current });
      setState("saved");
      setError(null);
    } catch (e) {
      setState("error");
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  // Do not lose a pending edit when the tab closes.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (state === "dirty" || state === "saving") e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state]);

  return (
    <div>
      {editing ? (
        <textarea
          className={styles.textarea}
          value={text}
          placeholder="Framing ideas, processing plan, gear notes, what to watch out for…"
          onChange={(e) => {
            setText(e.target.value);
            setState("dirty");
            if (timer.current) clearTimeout(timer.current);
            timer.current = setTimeout(flush, 1000);
          }}
          onBlur={() => {
            if (state === "dirty") void flush();
          }}
        />
      ) : (
        <div className={styles.visText} style={{ whiteSpace: "pre-wrap", fontSize: 14, minHeight: 60 }}>
          <Linkified text={text} />
        </div>
      )}
      <div className={styles.row} style={{ marginTop: 6, alignItems: "center" }}>
        <button
          type="button"
          className={styles.linkButton}
          onClick={async () => {
            if (editing && state === "dirty") await flush();
            setEditing((v) => !v);
          }}
        >
          {editing ? "Done" : "Edit notes"}
        </button>
        <span className={state === "error" ? styles.error : styles.sub} style={{ marginTop: 0 }}>
          {state === "saving" ? "Saving…" : state === "dirty" ? "Unsaved" : state === "error" ? error : editing && text ? "Saved" : ""}
        </span>
      </div>
    </div>
  );
}

/** Reference links: an address and an optional title each. */
export function PlanLinks({ plan, onChange }: { plan: TargetPlanDoc; onChange?: () => void }) {
  const [links, setLinks] = useState<PlanLink[]>(plan.links);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);

  const store = async (next: PlanLink[]) => {
    setError(null);
    try {
      const r = await planRequest(`/engine/api/plans/${plan.id}`, "PUT", { links: next });
      setLinks(r.plan.links);
      onChange?.();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  };
  const add = async () => {
    let u = url.trim();
    if (!u) return;
    if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
    if (await store([...links, { url: u, title: title.trim() || null }])) {
      setUrl("");
      setTitle("");
    }
  };
  const host = (u: string) => {
    try {
      return new URL(u).hostname.replace(/^www\./, "");
    } catch {
      return u;
    }
  };

  return (
    <div>
      {links.length ? (
        <ul className={styles.linkList}>
          {links.map((l, i) => (
            <li key={`${l.url}-${i}`}>
              <a href={l.url} target="_blank" rel="noreferrer">
                {l.title ?? host(l.url)}
              </a>
              {l.title ? <span className={styles.sub}>{host(l.url)}</span> : null}
              <button type="button" className={`${styles.linkButton} ${styles.danger}`} onClick={() => store(links.filter((_, k) => k !== i))} aria-label={`Remove ${l.title ?? l.url}`}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.muted} style={{ fontSize: 13, marginTop: 0 }}>
          No links yet: AstroBin images, forum threads, framing references…
        </p>
      )}
      <div className={styles.row}>
        <label className={styles.field} style={{ flex: "2 1 200px" }}>
          <span>Address</span>
          <input className={styles.input} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" onKeyDown={(e) => e.key === "Enter" && add()} />
        </label>
        <label className={styles.field} style={{ flex: "1 1 140px" }}>
          <span>Title (optional)</span>
          <input className={styles.input} value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
        </label>
        <button type="button" className="button" onClick={add} disabled={!url.trim()}>
          Add link
        </button>
      </div>
      {error ? <p className={styles.error}>{error}</p> : null}
    </div>
  );
}
