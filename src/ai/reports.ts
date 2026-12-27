// How much of each agent's last report the orchestrator gets. Measured on 471 real
// turns: half are over 3,300 characters, 99% under 7,300, and the longest had 25,500.

/** A longer one loses its middle: the outcome is at the start or at the end. */
const LONGEST = 12_000;
/** For all of them together. The newest come first, as the others were read before. */
const TOGETHER = 48_000;
const SHORT = 1_000;

function cut(text: string, most: number): string {
  if (text.length <= most) return text;
  const head = Math.ceil(most * 0.6);
  return `${text.slice(0, head)}\n…(${text.length - most} characters left out here)…\n${text.slice(head - most)}`;
}

/** Each report as it is sent, by project. */
export function fitReports(reports: { id: string; text: string; at: number }[]): Map<string, string> {
  let left = TOGETHER;
  const fit = new Map<string, string>();
  for (const r of [...reports].sort((a, b) => b.at - a.at)) {
    const whole = cut(r.text, LONGEST);
    const text = whole.length <= left ? whole : cut(r.text, SHORT);
    left -= text.length;
    fit.set(r.id, text);
  }
  return fit;
}
