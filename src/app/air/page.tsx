import type { Metadata } from "next";
import AirApp from "@/components/AirApp";

export const metadata: Metadata = {
  title: "JARVIS Air — control your computer with your hands",
  description: "Point to aim, close your hand to click, pinch to drag, thumb to scroll, palm to switch desktops. Hand tracking runs on-device in your browser.",
};

export default function AirPage() {
  return <AirApp />;
}
