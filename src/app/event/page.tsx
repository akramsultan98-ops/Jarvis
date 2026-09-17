import type { Metadata } from "next";
import EventExperience from "@/components/event/EventExperience";
import "./event.css";

export const metadata: Metadata = {
  title: "JARVIS Air — Event Experience",
  description: "Fullscreen gesture-controlled experiences for LED screens, exhibitions and brand activations.",
};

export default function EventPage() {
  return <EventExperience />;
}
