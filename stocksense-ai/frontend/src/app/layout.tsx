import type { Metadata } from "next";

import { Inter, Newsreader, Space_Mono } from "next/font/google";

import "./globals.css";

// Display, body/UI, and technical type are self-hosted by Next.js.
const newsreader = Newsreader({
  subsets: ["latin"],
  variable: "--font-newsreader",
  weight: "variable",
  style: ["normal", "italic"],
  display: "swap",
});

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  weight: "variable",
  style: "normal",
  display: "swap",
});

const spaceMono = Space_Mono({
  subsets: ["latin"],
  variable: "--font-space-mono",
  weight: ["400", "700"],
  style: "normal",
  display: "swap",
});

export const metadata: Metadata = {
  title: "StockSense AI — Research signals. Understand risk.",
  description: "Read-only stock research: forecasts for 8 trained tickers, NVDA-only next-trading-day direction, and delayed Yahoo daily-close data. Paper / SIMULATE sessions are local only.",
  openGraph: {
    title: "StockSense AI — Research signals. Understand risk.",
    description: "Explore trained forecasts and their limitations. Public read-only research, delayed daily-close data, and local paper / SIMULATE only.",
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${newsreader.variable} ${inter.variable} ${spaceMono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
