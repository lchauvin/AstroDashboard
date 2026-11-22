"use client";

import { ChevronDown } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { filterColor } from "@/lib/format";
import styles from "./plans.module.css";

export type FilterOption = { value: string; label: string; note?: string };

/**
 * A filter dropdown that shows each filter's colour square (a native <select> cannot).
 * Keyboard: Enter / Space / ↓ opens; ↑ ↓ Home End move; Enter picks; Escape or Tab closes.
 * The list is fixed-positioned so a scrolling table around it does not clip it.
 */
export function FilterSelect({ value, options, onChange, label }: { value: string; options: FilterOption[]; onChange: (v: string) => void; label: string }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; minWidth: number; up: boolean } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();
  const current = options.find((o) => o.value === value);

  const place = () => {
    const b = button.current;
    const r = b?.getBoundingClientRect();
    if (!b || !r) return;
    // The page may be zoomed (CSS zoom on <body>): the rect is in screen pixels, `left`/`top` of a
    // fixed element inside the zoom are in zoomed CSS pixels. The button's own ratio gives the factor.
    const z = b.offsetWidth ? r.width / b.offsetWidth : 1;
    const listH = Math.min(320, options.length * 34 + 8) * z;
    const up = r.bottom + listH > window.innerHeight && r.top > listH;
    setPos({ left: r.left / z, top: (up ? r.top - listH - 2 : r.bottom + 2) / z, minWidth: b.offsetWidth, up });
  };
  const show = () => {
    setActive(Math.max(0, options.findIndex((o) => o.value === value)));
    place();
    setOpen(true);
  };
  const pick = (i: number) => {
    const o = options[i];
    if (o) onChange(o.value);
    setOpen(false);
    button.current?.focus();
  };

  useLayoutEffect(() => {
    if (open) list.current?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e.type === "mousedown" && (list.current?.contains(e.target as Node) || button.current?.contains(e.target as Node))) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", close);
    window.addEventListener("resize", close);
    // Closes when the page scrolls (it would drift away from its button), not when the list itself scrolls.
    const onScroll = (e: Event) => e.target !== list.current && setOpen(false);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);
  useEffect(() => {
    // Scrolls the list only (scrollIntoView could scroll the page too).
    const ul = list.current;
    const li = ul?.querySelector<HTMLElement>(`[data-i="${active}"]`);
    if (!open || !ul || !li) return;
    if (li.offsetTop < ul.scrollTop) ul.scrollTop = li.offsetTop;
    else if (li.offsetTop + li.offsetHeight > ul.scrollTop + ul.clientHeight) ul.scrollTop = li.offsetTop + li.offsetHeight - ul.clientHeight;
  }, [open, active]);

  const onListKey = (e: React.KeyboardEvent) => {
    const keys: Record<string, () => void> = {
      ArrowDown: () => setActive((a) => Math.min(options.length - 1, a + 1)),
      ArrowUp: () => setActive((a) => Math.max(0, a - 1)),
      Home: () => setActive(0),
      End: () => setActive(options.length - 1),
      Enter: () => pick(active),
      " ": () => pick(active),
      Escape: () => {
        setOpen(false);
        button.current?.focus();
      },
      Tab: () => setOpen(false),
    };
    const f = keys[e.key];
    if (f) {
      if (e.key !== "Tab") e.preventDefault();
      f();
    }
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        className={`${styles.select} ${styles.filterSelect}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={`${label}: ${current?.label ?? value}`}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(e) => {
          if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
            e.preventDefault();
            show();
          }
        }}
      >
        <span className={styles.filterSquare} style={{ background: filterColor(value) }} aria-hidden="true" />
        <span>{current?.label ?? value}</span>
        <ChevronDown size={14} strokeWidth={1.8} aria-hidden style={{ marginLeft: "auto", opacity: 0.6 }} />
      </button>
      {open && pos ? (
        <ul
          ref={list}
          id={id}
          role="listbox"
          tabIndex={-1}
          aria-label={label}
          aria-activedescendant={`${id}-${active}`}
          className={styles.filterList}
          style={{ left: pos.left, top: pos.top, minWidth: pos.minWidth }}
          onKeyDown={onListKey}
        >
          {options.map((o, i) => (
            <li
              key={o.value}
              id={`${id}-${i}`}
              data-i={i}
              role="option"
              aria-selected={o.value === value}
              className={`${styles.filterOption} ${i === active ? styles.filterOptionActive : ""}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(i)}
            >
              <span className={styles.filterSquare} style={{ background: filterColor(o.value) }} aria-hidden="true" />
              <span>{o.label}</span>
              {o.note ? <span className={styles.muted} style={{ fontSize: 12 }}>{o.note}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
