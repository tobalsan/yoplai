import type { TeamOutcomes } from "./keeper.js";

const NAME_CHARS = 60;
const TEXT_CHARS = 200;

const clip = (text: string, chars: number) => Array.from(text).slice(0, chars).join("");

/**
 * Clip, order oldest-first and cap digest rows so `{"recentTeamOutcomes":[...]}`
 * stays within `maxBytes`. `through` is the newest time whose rows were all
 * included; a cap that splits an equal-time group falls back to the previous time.
 */
export function packTeamOutcomes(rows: TeamOutcomes["outcomes"], maxBytes: number): TeamOutcomes | undefined {
  const sorted = rows.map((row) => ({ sourceName: clip(row.sourceName, NAME_CHARS), text: clip(row.text, TEXT_CHARS), at: row.at }))
    .sort((a, b) => a.at - b.at);
  const size = (included: typeof sorted) => Buffer.byteLength(JSON.stringify({ recentTeamOutcomes: included }));
  const included: typeof sorted = [];
  for (const row of sorted) {
    if (size([...included, row]) <= maxBytes) {
      included.push(row);
      continue;
    }
    if (included.length) break;
    // The cap is authoritative: shorten the first row's text until it fits.
    let text = Array.from(row.text);
    while (text.length && size([{ ...row, text: text.join("") }]) > maxBytes) text = text.slice(0, Math.floor(text.length / 2));
    if (size([{ ...row, text: text.join("") }]) > maxBytes) return;
    included.push({ ...row, text: text.join("") });
  }
  if (!included.length) return;
  const last = included[included.length - 1]!.at;
  const split = included.length < sorted.length && sorted[included.length]!.at === last;
  const through = split ? [...included].reverse().find((row) => row.at < last)?.at ?? last : last;
  return { outcomes: included, through };
}
