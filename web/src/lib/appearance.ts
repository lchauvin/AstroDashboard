/**
 * The dashboard's presentation styles. "industry" is the original look and the default; the
 * others are CSS layers in src/styles/skins, switched on by html[data-style]. The choice is kept
 * in this browser (like the light/dark/night theme), so app/layout.tsx can apply it before the
 * first paint; Settings → Appearance changes it.
 */

export const STYLE_KEY = "astrodash-style";
export const DEFAULT_STYLE = "industry";

/** Styles that have a skin (every one but the default). Order = the picker's order after the default. */
export const SKINS = ["aurora", "almanac", "mission"] as const;

export type StyleId = typeof DEFAULT_STYLE | (typeof SKINS)[number];

const isSkin = (v: string | null): v is (typeof SKINS)[number] => (SKINS as readonly string[]).includes(v ?? "");

/** The style this browser uses (the default when none is stored, or storage is unavailable). */
export function readStyle(): StyleId {
  try {
    const v = localStorage.getItem(STYLE_KEY);
    return isSkin(v) ? v : DEFAULT_STYLE;
  } catch {
    return DEFAULT_STYLE;
  }
}

/** Shows `id` at once and remembers it; the default leaves nothing stored. */
export function applyStyle(id: StyleId) {
  const root = document.documentElement;
  if (id === DEFAULT_STYLE) delete root.dataset.style;
  else root.dataset.style = id;
  try {
    if (id === DEFAULT_STYLE) localStorage.removeItem(STYLE_KEY);
    else localStorage.setItem(STYLE_KEY, id);
  } catch {
    /* storage unavailable: the style still applies to this page */
  }
}

/**
 * Runs in <head> before the first paint: the stored style and theme, so the page never flashes
 * the wrong look (or light at night). `?style=<id>` in a URL picks a style too; `?style=default` clears it.
 */
export const PRE_PAINT_SCRIPT = `try{var d=document.documentElement,k=${JSON.stringify(STYLE_KEY)},r=/^(${SKINS.join("|")})$/,q=new URLSearchParams(location.search).get("style");if(q!==null){if(r.test(q))localStorage.setItem(k,q);else localStorage.removeItem(k)}var s=localStorage.getItem(k);if(s&&r.test(s))d.dataset.style=s;var t=localStorage.getItem("astrodash-theme");if(t==="dark"||t==="night")d.dataset.theme=t}catch(e){}`;
