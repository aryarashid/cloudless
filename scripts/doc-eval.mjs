// Tiny synthetic fixtures. Each source is exactly one passage. Score the requested
// fields and their citations, not the truth of arbitrary prose or reasoning.
export const comparison = {
  id: "plans",
  question: "Compare the cancellation terms for Oak and Maple.",
  sources: [
    { name: "Oak.txt", text: "Oak requires 24 hours notice for cancellation.", label: "Oak", hours: 24 },
    { name: "Maple.txt", text: "Maple requires 48 hours notice for cancellation.", label: "Maple", hours: 48 },
  ],
};

export const cases = [
  comparison,
  {
    id: "conflict",
    question: "How much notice does the Cedar contract require for cancellation? Compare the Draft and Signed versions separately.",
    sources: [
      { name: "Draft.txt", text: "Cedar contract, draft. Cancellation requires 12 hours notice.", label: "Draft", hours: 12 },
      { name: "Signed.txt", text: "Cedar contract, signed. Cancellation requires 36 hours notice.", label: "Signed", hours: 36 },
    ],
  },
  {
    id: "delivery",
    question: "Compare the delivery windows for Harbor, Birch and Willow.",
    sources: [
      { name: "Harbor.txt", text: "The Harbor delivery window is 8 hours.", label: "Harbor", hours: 8 },
      { name: "Birch.txt", text: "Birch has a delivery window of 18 hours.", label: "Birch", hours: 18 },
      { name: "Willow.txt", text: "Allow 28 hours for Willow delivery.", label: "Willow", hours: 28 },
    ],
  },
  {
    id: "absent-multiple",
    question: "How much is the overnight parking fee at Harbor? If missing, reply only with NOT STATED.",
    sources: [
      { name: "Harbor.txt", text: "Overnight parking at Harbor requires a permit. A bicycle locker costs $30." },
      { name: "Fees.txt", text: "Harbor charges a $20 fee for lost badges. Parking is on level two." },
    ],
  },
  {
    id: "absent",
    question: "What parking fee does Cedar charge? If there is no parking price, reply only with NOT STATED.",
    sources: [{ name: "Cedar.txt", text: "Cedar parking opens at 7 a.m. Bike rental costs $15." }],
  },
];

export function scoreAnswer(fixture, hits, answer) {
  const { sources } = fixture;
  // Citation numbers follow retrieval order, which can differ from import order.
  const positions = sources.map(source => hits.findIndex(hit => hit.name === source.name && hit.text === source.text) + 1);
  const retrieved = positions.filter(Boolean).length;
  const plain = answer.replace(/[*_`]/g, "").trim();
  if (fixture.id.startsWith("absent")) {
    return { retrieved, abstained: retrieved === sources.length && /^not stated\.?$/i.test(plain) };
  }

  // Ask for one label and duration per line. Ignore Markdown list numbering
  // and commentary without numbers. Reject conflicting or extra quantities.
  const lines = plain.split(/\n/).map(line => line.replace(/^\s*\d+[.)]\s+/, ""));
  const rows = lines.map(line => ({
    labels: sources.filter(source => new RegExp(`\\b${source.label}\\b`, "i").test(line)),
    quantities: line.replace(/\[\d+\]/g, "").match(/\d+(?:\.\d+)?/g) ?? [],
    hours: line.match(/\b(\d+)\s*(?:hours?|hrs?|h)\b/i)?.[1],
    negated: /\b(?:not|never|no longer|\w+n['’]t)\b/i.test(line),
    citations: [...line.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1])),
  })).filter(row => row.quantities.length || row.citations.length);
  let facts = 0, cited = 0, missingCitations = 0;
  for (const [index, source] of sources.entries()) {
    const claims = rows.filter(row => row.labels.includes(source));
    if (!positions[index] || claims.length !== 1) continue;
    const [claim] = claims;
    if (claim.negated || claim.labels.length !== 1 || claim.quantities.length !== 1 ||
        claim.hours !== String(source.hours) || claim.quantities[0] !== claim.hours) continue;
    facts++;
    if (!claim.citations.length) missingCitations++;
    if (claim.citations.length === 1 && claim.citations[0] === positions[index]) cited++;
  }
  return { retrieved, facts, cited, missingCitations, extraRows: rows.filter(row => !row.labels.length).length };
}

export function summarize(scores) {
  const total = key => scores.reduce((n, s) => n + (s[key] ?? 0), 0);
  const sources = cases.flatMap(c => c.sources);
  const facts = sources.filter(s => s.hours !== undefined).length;
  const ratio = (key, max) => `${total(key)}/${max}`;
  return {
    retrieved: ratio("retrieved", sources.length),
    correctDurations: ratio("facts", facts),
    correctlyCitedDurations: ratio("cited", facts),
    missingCitationsOnCorrectDurations: total("missingCitations"),
    wrongCitationsOnCorrectDurations: total("facts") - total("cited") - total("missingCitations"),
    missingPriceAbstention: ratio("abstained", cases.filter(c => c.id.startsWith("absent")).length),
    extraRows: total("extraRows"),
  };
}
