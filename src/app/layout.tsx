import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "JARVIS Air — control your computer with your hands",
  description:
    "Point to aim, close your hand to click, pinch to drag, thumb to scroll, palm to switch desktops. Hand tracking runs on-device in your browser.",
  applicationName: "JARVIS Air",
};

export const viewport: Viewport = {
  themeColor: "#07090c",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
