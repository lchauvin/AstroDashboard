import Link from "next/link";

import { EngineNotice } from "@/components/EngineNotice";
import { AppearanceSettings } from "@/components/settings/AppearanceSettings";
import { LibrarySettings, type LibraryRoot } from "@/components/settings/LibrarySettings";
import { LiveIngestSettings, type LiveConn } from "@/components/settings/LiveIngestSettings";
import { NotifySettings } from "@/components/settings/NotifySettings";
import { GoalCapForm, RigForm, ScheduleForm } from "@/components/settings/RigForm";
import { SCHEDULE_DEFAULTS } from "@/lib/planning/schedule";
import { SitesManager, type LearnedBin, type SiteSky } from "@/components/settings/SitesManager";
import type { Suggestion } from "@/components/settings/SitesMap";
import styles from "@/components/settings/settings.module.css";
import { engineGet } from "@/lib/engine";
import { ago, type IngestStatus, type LiveState } from "@/lib/live";
import { NOTIFY_DEFAULTS } from "@/server/notify";
import { loadPlanningData } from "@/server/planning";
import pageStyles from "../library/library.module.css";

export const dynamic = "force-dynamic";
export const metadata = { title: "Settings" };

const TABS = [
  { id: "sites", label: "Sites" },
  { id: "rig", label: "Rig" },
  { id: "goals", label: "Goals · Schedule" },
  { id: "library", label: "Library" },
  { id: "live", label: "Live · Ingest" },
  { id: "notify", label: "Notifications" },
  { id: "appearance", label: "Appearance" },
] as const;

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const { tab: rawTab } = await searchParams;
  const tab = TABS.some((t) => t.id === rawTab) ? rawTab! : "sites";
  const [data, suggest, horizon] = await Promise.all([
    loadPlanningData(),
    engineGet<{ suggestions: Suggestion[] }>("/api/sites/suggest"),
    engineGet<{ bins: LearnedBin[] }>("/api/horizon"),
  ]);
  const roots = tab === "library" ? await engineGet<{ roots: LibraryRoot[] }>("/api/library/roots") : null;
  const [live, ingest] =
    tab === "live" ? await Promise.all([engineGet<LiveState>("/api/live/state?graph=30"), engineGet<IngestStatus>("/api/ingest")]) : [null, null];

  return (
    <main className="page">
      <div className={pageStyles.head}>
        <div>
          <div className="eyebrow">Configuration · stored in the dashboard, never in the data folder</div>
          <h1 className={pageStyles.title}>Settings</h1>
        </div>
      </div>
      <nav className={styles.tabs} aria-label="Settings sections">
        {TABS.map((t) => (
          <Link key={t.id} href={`/settings?tab=${t.id}`} className={tab === t.id ? `${styles.tab} ${styles.tabOn}` : styles.tab} aria-current={tab === t.id ? "page" : undefined}>
            {t.label}
          </Link>
        ))}
      </nav>

      {tab === "appearance" ? (
        // Kept in the browser: works with the engine down.
        <AppearanceSettings />
      ) : !data.ok ? (
        <EngineNotice reason={data.reason} message={data.message} />
      ) : tab === "sites" ? (
        <SitesManager
          sites={data.data.context.sites}
          suggestions={suggest.ok ? suggest.data.suggestions : []}
          learned={horizon.ok ? horizon.data.bins : []}
          sky={data.data.context.sites.map(
            (s): SiteSky => ({ siteId: s.id, lSqm: data.data.calibration[s.id]?.filters.L?.sqmEquivalent ?? null, frames: data.data.calibration[s.id]?.frames ?? 0 }),
          )}
        />
      ) : tab === "rig" ? (
        <RigForm
          saved={data.data.context.settings.rig}
          detected={data.data.context.detectedRig}
          resolved={{
            telescope: data.data.rig.telescope.name,
            camera: data.data.rig.camera.name,
            pixelScale: data.data.rig.pixelScale,
            aperture: data.data.rig.telescope.apertureMm,
            focal: data.data.rig.telescope.focalLengthMm,
            readNoise: data.data.rig.camera.readNoiseE,
          }}
        />
      ) : tab === "goals" ? (
        <div style={{ maxWidth: 760 }}>
          <p className={styles.hint} style={{ marginBottom: 16 }}>
            Goals are set per target and filter on each target&apos;s Library or planning page. A Match goal is flagged when the
            hours it implies exceed this cap, or the usable hours left in the next 90 nights.
          </p>
          <GoalCapForm cap={data.data.context.settings.goalCapHours} />
          <h2 className="section-title" style={{ marginTop: 36 }}>Night schedule</h2>
          <p className={styles.hint} style={{ margin: "8px 0 16px" }}>
            Each night is cut into long blocks, one target each: your targets and active plans first, switching when one goes
            behind the horizon or sinks. Covering the night comes first; then targets that share filters are preferred, so the
            night needs fewer flat sets. The night page can lock a main target or skip one for that night.
          </p>
          <ScheduleForm saved={{ ...SCHEDULE_DEFAULTS, ...data.data.context.settings.schedule }} />
        </div>
      ) : tab === "library" ? (
        <LibrarySettings archiveDirs={data.data.context.settings.library?.archiveDirs ?? []} roots={roots?.ok ? roots.data.roots : null} />
      ) : tab === "notify" ? (
        <NotifySettings saved={{ ...NOTIFY_DEFAULTS, ...data.data.context.settings.notify }} />
      ) : (
        <LiveIngestSettings
          observatory={data.data.context.settings.observatory ?? { ninaHost: "127.0.0.1", ninaPort: 1888, phd2Host: "127.0.0.1", phd2Instance: 1 }}
          advisor={data.data.context.settings.advisor ?? { enabled: false, model: "ollama/llama3.1:8b", ollamaUrl: "http://localhost:11434", intervalMin: 10, targetRms: 0.8, effort: "none", autoApply: false }}
          downloadDir={data.data.context.settings.ingest?.downloadDir ?? ""}
          skyMonitor={data.data.context.settings.skyMonitor ?? { enabled: false, windowS: 60, lostPct: 75, dimPct: 50, clearAfterS: 120, giveUpMin: 120 }}
          conn={live?.ok ? liveConn(live.data) : null}
          ingest={ingest?.ok ? ingest.data : null}
        />
      )}
    </main>
  );
}

function liveConn(s: LiveState): LiveConn {
  return {
    nina: s.nina.connected,
    ninaError: s.nina.error,
    phd2: s.phd2.connected,
    phd2Error: s.phd2.error,
    simulated: s.simulated,
    key: s.advisor.key,
    sky: s.sky ? { server: s.sky.server, ninaRead: s.sky.polled ? ago(s.sky.polled.t, s.serverTime) : "" } : null,
  };
}
