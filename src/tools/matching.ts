/**
 * Lowercases the text and drops its punctuation and spaces, so that "nodejs"
 * matches "Node.js" and "environment-variable" matches "EnvironmentVariable"
 */
export function collapse(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

// Beyond this count, the terms of a query add little but cost time on every entry
const MAX_TERMS = 20;

// Words of a question that say nothing of what it looks for: "how" would
// otherwise rank "How Clever Cloud Works" first for any question, and "my"
// would match "mysql". Short words that do tell something, such as "go" or
// "s3", stay.
const STOP_WORDS = new Set(
  [
    "a am an as at be by do i if in is it me my no of on or so to up us we",
    "about after all and any are can could does for from have how into its not our should",
    "that the their them then there these this what when where which who why will with you your",
  ]
    .join(" ")
    .split(" "),
);

/**
 * The terms of a query, collapsed, without a plural ending, so that "logs"
 * matches "Log", and without stop words, unless the query holds nothing else
 */
export function toTerms(query: string): string[] {
  const terms = query.split(/\s+/).map(collapse).filter(Boolean);
  const telling = terms.filter((term) => !STOP_WORDS.has(term));
  return (telling.length > 0 ? telling : terms).slice(0, MAX_TERMS).map(singular);
}

// A stem shorter than this, such as "us" for "uses", would match too much
const MIN_STEM_LENGTH = 4;

/**
 * The term without its plural ending, cut to a stem that both forms hold:
 * "policies" to "polic", "addresses" to "address", "logs" to "log"
 */
function singular(term: string): string {
  if (term.length <= 3) return term;
  if (term.endsWith("ies") && term.length - 3 >= MIN_STEM_LENGTH) return term.slice(0, -3);
  if (/(?:ss|x|ch|sh|s)es$/.test(term) && term.length - 2 >= MIN_STEM_LENGTH) return term.slice(0, -2);
  if (term.endsWith("s") && !term.endsWith("ss")) return term.slice(0, -1);
  return term;
}

// Below this length, a term such as "a" or "to" matches almost every entry:
// it doesn't count when ranking the entries that hold only some of the terms
const MIN_RANKED_TERM_LENGTH = 3;

/**
 * The entries whose text holds every term. When none does, the entries that
 * hold some of the terms, best first, flagged as partial: a natural question,
 * such as "how to deploy a python app", rarely matches as a whole.
 *
 * A term that more than half of the entries hold, such as "the" or "how", tells
 * them apart no better than nothing: it is left out, unless all the terms are
 * such. Partial matches come by a score that weighs each term they hold by its
 * rarity, so that "python" outweighs "app", and twice when the name of the
 * entry holds it.
 *
 * When fewer than `fillTo` entries hold every term, `others` gives the best of
 * those holding only some: one rare word, such as "recent", must not hide the
 * commands the rest of the query describes.
 *
 * Returns the terms it kept, with the matches.
 */
export function matchTerms<T>(
  entries: readonly T[],
  terms: readonly string[],
  { textOf, nameOf, fillTo = 0 }: { textOf: (entry: T) => string; nameOf: (entry: T) => string; fillTo?: number },
): { matches: T[]; partial: boolean; others: T[]; terms: string[] } {
  const texts = entries.map((entry) => collapse(textOf(entry)));
  const counts = new Map(terms.map((term) => [term, texts.filter((text) => text.includes(term)).length]));
  const telling = terms.filter((term) => counts.get(term)! <= entries.length / 2);
  const kept = telling.length > 0 ? telling : [...terms];

  const holdsAll = entries.map((_, index) => kept.every((term) => texts[index]!.includes(term)));
  const all = entries.filter((_, index) => holdsAll[index]);
  if (kept.length < 2) return { matches: all, partial: false, others: [], terms: kept };
  if (all.length >= fillTo && all.length > 0) return { matches: all, partial: false, others: [], terms: kept };

  const weights = kept
    .filter((term) => term.length >= MIN_RANKED_TERM_LENGTH)
    .map((term) => [term, Math.log((entries.length + 1) / (counts.get(term)! + 1))] as const);
  const ranked = entries
    .map((entry, index) => {
      const name = collapse(nameOf(entry));
      let score = 0;
      for (const [term, weight] of weights) {
        if (texts[index]!.includes(term)) score += name.includes(term) ? 2 * weight : weight;
      }
      return { entry, index, score };
    })
    .filter(({ index, score }) => score > 0 && !holdsAll[index])
    // A stable sort: entries of the same score keep their order
    .sort((a, b) => b.score - a.score)
    .map(({ entry }) => entry);
  return all.length > 0
    ? { matches: all, partial: false, others: ranked, terms: kept }
    : { matches: ranked, partial: true, others: [], terms: kept };
}

/** The query as the response repeats it, cut so that a long one can't fill the output budget */
export function quoteQuery(query: string): string {
  return JSON.stringify(query.length > 100 ? `${query.slice(0, 100)}…` : query);
}
