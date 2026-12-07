import type { Metadata } from "next";
import {
  Barlow,
  Barlow_Condensed,
  Chakra_Petch,
  Fraunces,
  Geist_Mono,
  IBM_Plex_Mono,
  IBM_Plex_Sans,
  Inter,
  JetBrains_Mono,
  Plus_Jakarta_Sans,
  Source_Serif_4,
} from "next/font/google";

import { Header } from "@/components/Header";
import { PRE_PAINT_SCRIPT } from "@/lib/appearance";
import "@/styles/global.css";

const barlow = Barlow({
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  variable: "--font-barlow",
  display: "swap",
});

const barlowCondensed = Barlow_Condensed({
  subsets: ["latin"],
  weight: ["400", "600"],
  variable: "--font-barlow-condensed",
  display: "swap",
});

// The alternative styles' faces (src/styles/skins). Not preloaded: a browser only
// fetches a face once the active style uses it, so the default style costs nothing.
// (next/font wants each call's options written out as a literal.)
const inter = Inter({ subsets: ["latin"], display: "swap", preload: false, variable: "--font-inter" });
const jakarta = Plus_Jakarta_Sans({ subsets: ["latin"], display: "swap", preload: false, variable: "--font-jakarta" });
const geistMono = Geist_Mono({ subsets: ["latin"], display: "swap", preload: false, variable: "--font-geist-mono" });
const fraunces = Fraunces({ subsets: ["latin"], style: ["normal", "italic"], display: "swap", preload: false, variable: "--font-fraunces" });
const sourceSerif = Source_Serif_4({
  subsets: ["latin"],
  style: ["normal", "italic"],
  display: "swap",
  preload: false,
  variable: "--font-source-serif",
});
const plexMono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  display: "swap",
  preload: false,
  variable: "--font-plex-mono",
});
const chakra = Chakra_Petch({
  subsets: ["latin"],
  weight: ["500", "600", "700"],
  display: "swap",
  preload: false,
  variable: "--font-chakra",
});
const plexSans = IBM_Plex_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  display: "swap",
  preload: false,
  variable: "--font-plex-sans",
});
const jetbrains = JetBrains_Mono({ subsets: ["latin"], display: "swap", preload: false, variable: "--font-jetbrains" });

const fontVars = [barlow, barlowCondensed, inter, jakarta, geistMono, fraunces, sourceSerif, plexMono, chakra, plexSans, jetbrains]
  .map((f) => f.variable)
  .join(" ");

export const metadata: Metadata = {
  title: { default: "AstroDashboard", template: "%s · AstroDashboard" },
  description: "Library, diagnostics, live monitoring and planning for the observatory.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={fontVars} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: PRE_PAINT_SCRIPT }} />
      </head>
      <body>
        <Header />
        {children}
      </body>
    </html>
  );
}
