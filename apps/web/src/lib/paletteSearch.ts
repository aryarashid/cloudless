/** Lower case, without accents, so "resume" finds "Résumé". */
const fold = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

const WORD_BREAK = /[\s\-_/.,:;()[\]"'“”‘’]/;

/**
 * How well a row answers what was typed. Every word typed has to appear somewhere. A word that
 * starts the title counts most, then one that starts a word in it, then one inside a word, and
 * last one found only in the supporting text. 0 means the row does not match.
 */
export function matchScore(query: string, title: string, supporting = ""): number {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return 1;
  const main = fold(title);
  const extra = fold(supporting);
  let score = 0;
  for (const word of words) {
    const at = main.indexOf(word);
    if (at === 0) score += 8;
    else if (at > 0 && WORD_BREAK.test(main[at - 1] ?? "")) score += 6;
    else if (at > 0) score += 4;
    else if (extra.includes(word)) score += 1;
    else return 0;
  }
  return score;
}

/** The rows that match, best first. Rows that match equally keep the order they came in. */
export function rankMatches<Row>(
  query: string,
  rows: readonly Row[],
  describe: (row: Row) => { title: string; supporting?: string },
): Row[] {
  if (!query.trim()) return [...rows];
  return rows
    .map((row, index) => {
      const { title, supporting } = describe(row);
      return { row, index, score: matchScore(query, title, supporting) };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.row);
}
