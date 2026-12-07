"use client";

import { useEffect, useState } from "react";

import { applyStyle, DEFAULT_STYLE, readStyle, type StyleId } from "@/lib/appearance";
import styles from "./settings.module.css";

type Palette = { bg: string; panel: string; border: string; text: string; muted: string; accent: string };
type Option = {
  id: StyleId;
  name: string;
  blurb: string;
  /** The style's own heading face, so each name previews its type. */
  font: string;
  upper: boolean;
  radius: number;
  light: Palette;
  dark: Palette;
};

// Thumbnails only: the real values live in dashboard-tokens.css and src/styles/skins.
const OPTIONS: Option[] = [
  {
    id: "industry",
    name: "Industry",
    blurb: "The original look: flat hairline frames with registration marks, condensed capitals, mono labels.",
    font: 'var(--font-barlow-condensed), "Barlow Condensed", sans-serif',
    upper: true,
    radius: 0,
    light: { bg: "#f2f2f3", panel: "#f2f2f3", border: "rgba(29,31,32,0.2)", text: "#1d1f20", muted: "#7a7a7d", accent: "#5980a6" },
    dark: { bg: "#0c0e11", panel: "#0c0e11", border: "rgba(242,242,243,0.18)", text: "#e6e8ea", muted: "#98989b", accent: "#749dc4" },
  },
  {
    id: "aurora",
    name: "Aurora",
    blurb: "Soft and modern: rounded white cards, a frosted header, pill navigation, an indigo and teal glow.",
    font: 'var(--font-jakarta), "Plus Jakarta Sans", sans-serif',
    upper: false,
    radius: 7,
    light: { bg: "#f4f5fb", panel: "#ffffff", border: "rgba(26,28,43,0.08)", text: "#1a1c2b", muted: "#696e88", accent: "#5b54e8" },
    dark: { bg: "#0b0d18", panel: "#15182b", border: "rgba(231,233,246,0.08)", text: "#e7e9f6", muted: "#9196b2", accent: "#8f8bff" },
  },
  {
    id: "almanac",
    name: "Almanac",
    blurb: "A printed observing log: paper and ink, serif type, double-rule frames; walnut and brass in the dark.",
    font: 'var(--font-fraunces), "Fraunces", Georgia, serif',
    upper: false,
    radius: 2,
    light: { bg: "#f3eee2", panel: "#f9f5eb", border: "rgba(43,37,29,0.3)", text: "#2b251d", muted: "#786b55", accent: "#1f4f7a" },
    dark: { bg: "#15120e", panel: "#1b1712", border: "rgba(214,170,92,0.35)", text: "#ece2cd", muted: "#a6998a", accent: "#d6aa5c" },
  },
  {
    id: "mission",
    name: "Mission Control",
    blurb: "A flight-deck display: a grid ground, cyan corner brackets, bracketed navigation, mono labels.",
    font: 'var(--font-chakra), "Chakra Petch", sans-serif',
    upper: true,
    radius: 0,
    light: { bg: "#e7edf1", panel: "#f7fafc", border: "rgba(8,122,138,0.35)", text: "#0b1e28", muted: "#5e717e", accent: "#087a8a" },
    dark: { bg: "#060a10", panel: "#0a121b", border: "rgba(54,209,224,0.35)", text: "#d4e5ed", muted: "#7d98a6", accent: "#36d1e0" },
  },
];

const vars = (p: Palette, radius: number) =>
  ({
    "--pv-bg": p.bg,
    "--pv-panel": p.panel,
    "--pv-border": p.border,
    "--pv-text": p.text,
    "--pv-muted": p.muted,
    "--pv-accent": p.accent,
    "--pv-radius": `${radius}px`,
  }) as React.CSSProperties;

function Thumb({ option }: { option: Option }) {
  return (
    <span className={styles.stylePreview} aria-hidden="true">
      {[option.light, option.dark].map((p, i) => (
        <span key={i} className={styles.pvHalf} style={vars(p, option.radius)}>
          <span className={styles.pvCard}>
            <span className={styles.pvTitle} />
            <span className={styles.pvLine} />
            <span className={styles.pvLine} style={{ width: "62%" }} />
            <span className={styles.pvAccent} />
          </span>
        </span>
      ))}
    </span>
  );
}

/** Settings → Appearance: the dashboard's style, kept in this browser. */
export function AppearanceSettings() {
  const [current, setCurrent] = useState<StyleId | null>(null);

  useEffect(() => {
    setCurrent(readStyle());
  }, []);

  const pick = (id: StyleId) => {
    applyStyle(id);
    setCurrent(id);
  };

  return (
    <div>
      <h3 className="eyebrow">Style</h3>
      <p className={styles.hint} style={{ marginTop: 6, maxWidth: 760 }}>
        Type, colours and frames; the pages and what they do stay the same. It applies at once and is kept in this browser, so the
        observatory PC and your phone can each have their own. Light, dark and the red night mode stay on the header&apos;s theme button;
        night mode is red in every style.
      </p>
      <div className={styles.styleGrid} role="radiogroup" aria-label="Style">
        {OPTIONS.map((o) => {
          const on = current === o.id;
          return (
            <label key={o.id} className={on ? `${styles.styleCard} ${styles.styleCardOn}` : styles.styleCard}>
              <input type="radio" name="dashboard-style" value={o.id} checked={on} onChange={() => pick(o.id)} className="sr-only" />
              <Thumb option={o} />
              <span className={styles.styleHead}>
                <span
                  className={styles.styleName}
                  style={{ fontFamily: o.font, textTransform: o.upper ? "uppercase" : "none", letterSpacing: o.upper ? "0.08em" : "-0.01em" }}
                >
                  {o.name}
                </span>
                {o.id === DEFAULT_STYLE ? <span className={styles.tag}>Default</span> : null}
                {on ? <span className={styles.styleInUse}>In use</span> : null}
              </span>
              <span className={styles.hint}>{o.blurb}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
}
