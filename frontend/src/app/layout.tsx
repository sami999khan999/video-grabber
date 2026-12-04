import type { Metadata } from "next";
// Bundled fonts: builds don't depend on reaching Google Fonts
import "@fontsource-variable/rubik";
import "@fontsource-variable/playfair-display/wght-italic.css";
import "./globals.css";
import "./wall.css";

import Providers from "@/components/Providers";

export const metadata: Metadata = {
  title: "Video Grabber",
  description:
    "Paste a video or playlist link and pull it down: live progress, parallel downloads.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className="pp-ui antialiased">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
