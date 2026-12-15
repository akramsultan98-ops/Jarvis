import type { VoiceLang } from "./voice.ts";

/** JARVIS's first words when you press ENGAGE — in the listening language, which starts as English. */
export function greeting(lang: VoiceLang, demo: boolean, user?: { name: string | null; nameAr: string | null } | null, rand: () => number = Math.random) {
  const h = Number(new Date().toLocaleString("en-GB", { hour: "numeric", hour12: false, timeZone: "Africa/Cairo" }));
  const pick = (xs: string[]) => xs[Math.min(xs.length - 1, Math.floor(rand() * xs.length))];
  if (lang.startsWith("ar")) {
    const name = user?.nameAr ?? user?.name;
    const hello = `${h < 12 ? "صباح الخير" : "مساء الخير"}${name ? ` يا ${name}` : ""}.`;
    return demo ? `${hello} شغال في وضع التجربة دلوقتي.` : `${hello} ${pick(["كله تمام وجاهز. قولي محتاج إيه؟", "أنا معاك. نبدأ بإيه؟", "كله شغال. إيه الأخبار؟"])}`;
  }
  const part = h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  const hello = `${part}${user?.name ? `, ${user.name}` : ""}.`;
  return demo ? `${hello} I'm running in demo mode for now.` : `${hello} ${pick(["Everything's up and running. What can I do for you?", "I'm all yours. Where do we start?", "All systems are up. What's on your mind?"])}`;
}
