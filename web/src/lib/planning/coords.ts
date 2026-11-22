/**
 * Coordinates typed by hand, one field each (Planning → Plans → Manual):
 *  RA  "05 35 17.3", "5:35:17", "5h35m17s", "5.588h" → hours; a plain number ("83.82") is degrees.
 *  Dec "-05 23 28", "-5°23'28\"", "-5d23m", "-5.39".
 * Returns degrees, or null when it cannot be read.
 */

function sexa(text: string): { sign: number; parts: number[] } | null {
  const t = text.trim().replace(/[−–]/g, "-");
  if (!t || !/^[+-]?\d/.test(t)) return null;
  const sign = t.startsWith("-") ? -1 : 1;
  const nums = t.replace(/^[+-]/, "").match(/\d+(?:[.,]\d+)?/g);
  if (!nums || nums.length > 3) return null;
  // Anything other than digits, separators and unit letters is not a coordinate.
  if (/[^0-9.,\s:hmsd°'′"″+-]/i.test(t)) return null;
  return { sign, parts: nums.map((n) => Number(n.replace(",", "."))) };
}

const join = ([a, b = 0, c = 0]: number[]) => a + b / 60 + c / 3600;

export function parseRa(text: string): number | null {
  const s = sexa(text);
  if (!s || s.sign < 0) return null;
  const hours = /[h:\s]/i.test(text.trim()) || s.parts.length > 1;
  const v = hours ? join(s.parts) * 15 : s.parts[0];
  if (s.parts.length > 1 && (s.parts[1] >= 60 || (s.parts[2] ?? 0) >= 60)) return null;
  return Number.isFinite(v) && v >= 0 && v < 360 ? v : null;
}

export function parseDec(text: string): number | null {
  const s = sexa(text);
  if (!s) return null;
  if (s.parts.length > 1 && (s.parts[1] >= 60 || (s.parts[2] ?? 0) >= 60)) return null;
  const v = s.sign * join(s.parts);
  return Number.isFinite(v) && v >= -90 && v <= 90 ? v : null;
}
