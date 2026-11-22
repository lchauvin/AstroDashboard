export const dynamic = "force-dynamic";

/**
 * `?ra=83.82&dec=-5.39&fov=1.5` → a north-up, east-left JPEG of the sky there, for the framing planner.
 * CDS hips2fits (DSS2 colour) first; when CDS does not answer, NASA SkyView (DSS2 red, greyscale). Only
 * the position and field size are sent. Recent images are kept in memory, and a CDS failure is
 * remembered for a while so the fallback does not wait on it every time.
 */

const PX = 900;
const CDS_TIMEOUT_MS = 7000;
const SKYVIEW_TIMEOUT_MS = 40_000;
const CDS_BACKOFF_MS = 10 * 60_000;
const CACHE_MAX = 40;

type Img = { body: ArrayBuffer; type: string; source: string };
const cache = new Map<string, Img>();
let cdsDownUntil = 0;

function cdsUrl(ra: number, dec: number, fov: number) {
  const q = new URLSearchParams({
    hips: "CDS/P/DSS2/color",
    width: String(PX),
    height: String(PX),
    fov: fov.toFixed(4),
    projection: "TAN",
    coordsys: "icrs",
    rotation_angle: "0",
    ra: ra.toFixed(6),
    dec: dec.toFixed(6),
    format: "jpg",
  });
  return `https://alasky.cds.unistra.fr/hips-image-services/hips2fits?${q}`;
}

function skyviewUrl(ra: number, dec: number, fov: number) {
  const q = new URLSearchParams({
    Survey: "DSS2 Red",
    Position: `${ra.toFixed(6)},${dec.toFixed(6)}`,
    Coordinates: "J2000",
    Projection: "Tan",
    Size: fov.toFixed(4),
    Pixels: String(PX),
    Scaling: "Log",
    Return: "JPEG",
  });
  return `https://skyview.gsfc.nasa.gov/current/cgi/runquery.pl?${q}`;
}

async function fetchImage(url: string, timeoutMs: number): Promise<{ body: ArrayBuffer; type: string } | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok || !type.startsWith("image/")) return null;
    const body = await res.arrayBuffer();
    // SkyView answers "no data in the selected region" with a tiny image; treat it as a miss.
    return body.byteLength > 8000 ? { body, type } : null;
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  const sp = new URL(request.url).searchParams;
  const ra = Number(sp.get("ra"));
  const dec = Number(sp.get("dec"));
  const fov = Number(sp.get("fov"));
  if (!(ra >= 0 && ra <= 360 && dec >= -90 && dec <= 90 && fov > 0 && fov <= 30)) {
    return new Response("ra 0–360, dec ±90, fov 0–30°", { status: 400 });
  }
  const key = `${ra.toFixed(4)},${dec.toFixed(4)},${fov.toFixed(3)}`;
  let img = cache.get(key);
  if (!img) {
    let got: { body: ArrayBuffer; type: string } | null = null;
    let source = "";
    if (Date.now() >= cdsDownUntil) {
      got = await fetchImage(cdsUrl(ra, dec, fov), CDS_TIMEOUT_MS);
      if (got) source = "DSS2 colour · CDS hips2fits";
      else cdsDownUntil = Date.now() + CDS_BACKOFF_MS;
    }
    if (!got) {
      got = await fetchImage(skyviewUrl(ra, dec, fov), SKYVIEW_TIMEOUT_MS);
      if (got) source = "DSS2 red · NASA SkyView";
    }
    if (!got) return new Response("No sky survey answered (CDS, NASA SkyView).", { status: 502 });
    img = { ...got, source };
    cache.set(key, img);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
  return new Response(img.body, {
    headers: { "Content-Type": img.type, "Cache-Control": "private, max-age=604800", "X-Sky-Source": img.source },
  });
}
