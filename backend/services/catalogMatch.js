function normalize(value) {
  return String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/(\d)\s*(milligrams?|mg)\b/g, '$1mg')
    .replace(/[^\p{L}\p{N}.%/]+/gu, ' ').trim();
}

export function mentionsProduct(message, name) {
  const words = value => normalize(value).replace(/\b(tablet|capsule|vial|sachet)s\b/g, '$1')
    .match(/[\p{L}\p{N}]+/gu) || [];
  const spoken = new Set(words(message));
  return words(name).every(word => spoken.has(word));
}

function spellingDistance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  let beforePrevious;
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row.push(Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + Number(a[i - 1] !== b[j - 1])));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j], beforePrevious[j - 2] + 1);
      }
    }
    beforePrevious = previous;
    previous = row;
  }
  return previous[b.length];
}

function tokenScore(word, tokens) {
  if (tokens.includes(word)) return 1;
  if (!/^\p{L}{4,}$/u.test(word)) return 0;
  let best = 0;
  for (const token of tokens) {
    if (!/^\p{L}+$/u.test(token) || Math.abs(word.length - token.length) > 3) continue;
    const distance = spellingDistance(word, token);
    if (distance <= 3) best = Math.max(best, 1 - distance / Math.max(word.length, token.length));
  }
  return best;
}

export function buildCatalogIndex(rows) {
  const exact = new Map();
  const entries = rows.map(row => {
    const name = normalize(row.medicine_name);
    for (const key of new Set([name, String(row.pzn ?? '')].filter(Boolean))) {
      if (!exact.has(key)) exact.set(key, []);
      exact.get(key).push(row);
    }
    const displayTokens = name.split(' ');
    return { row, displayTokens, tokens: [...displayTokens, ...normalize(row.generic_name).split(' ')],
      form: normalize(row.unit_type).replace(/s$/, '') };
  });
  return { exact, entries };
}

export function catalogMatches(request, index) {
  const normalized = normalize(request);
  const noMatch = { matches: [], suggestions: [] };
  if (!normalized || normalized.length > 200) return noMatch;
  const exact = index.exact.get(normalized);
  if (exact) return { matches: exact, suggestions: [] };
  const form = normalized.match(/\b(tablet|capsule|vial|sachet)s?\b/)?.[1];
  const term = normalized.replace(/\b(?:tablets?|capsules?|vials?|sachets?)(?: of)?\b/g, '').trim();
  if (!term || !/\p{L}/u.test(term.replace(/\d+(?:\.\d+)?(?:mg|mcg|g|ml|iu)?/g, ''))) return noMatch;
  const words = term.split(/\s+/);
  const possible = form ? index.entries.filter(entry => entry.form === form) : index.entries;
  const matches = possible.filter(entry => words.every(word => entry.tokens.includes(word)));
  if (matches.length) return { matches: matches.map(entry => entry.row), suggestions: [] };

  const suggestions = [];
  for (const { row, tokens, displayTokens } of possible) {
    const score = Math.min(...words.map(word => tokenScore(word, tokens)));
    if (score >= 0.7) {
      const displayScore = Math.min(...words.map(word => tokenScore(word, displayTokens)));
      suggestions.push({ row, score, displayScore });
    }
  }
  suggestions.sort((a, b) => b.score - a.score || b.displayScore - a.displayScore ||
    a.row.medicine_name.localeCompare(b.row.medicine_name));
  return { matches: [], suggestions: suggestions.map(entry => entry.row) };
}

export function stockQuestion(message) {
  const text = message.trim().replace(/[?!.]+$/, '');
  const match = text.match(/^(?:is|are) (.+?) (?:available|in stock)(?: now| today)?$/i) ||
    text.match(/^(?:do you (?:have|stock|carry)|have you got) (.+)$/i);
  return match?.[1].replace(/^(?:any|the|some)\s+/i, '').replace(/\s+(?:available|in stock)$/i, '')
    .replace(/[?.!,]?\s+in\s+(?=\d)/gi, ' ');
}
