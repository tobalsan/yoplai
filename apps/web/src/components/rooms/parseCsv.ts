function detectDelimiter(text: string): "," | ";" {
  let quoted = false;
  let commas = 0;
  let semicolons = 0;
  for (const char of text) {
    // An escaped pair toggles twice, so it leaves the quoted state unchanged.
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === "\r" || char === "\n") break;
    if (char === ",") commas++;
    if (char === ";") semicolons++;
  }
  return semicolons > commas ? ";" : ",";
}

export function* csvRows(text: string, maxColumns = Infinity): Generator<string[]> {
  const delimiter = detectDelimiter(text);
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let fieldStart = 0;
  let keepField = true;

  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quoted) {
      if (char !== '"') {
        if (keepField) field += char;
      } else if (text[index + 1] === '"') {
        if (keepField) field += '"';
        index++;
      } else quoted = false;
      continue;
    }
    if (char === '"' && index === fieldStart) {
      quoted = true;
      continue;
    }
    if (char !== delimiter && char !== "\r" && char !== "\n") {
      if (keepField) field += char;
      continue;
    }
    if (keepField) row.push(field);
    field = "";
    if (char !== delimiter) {
      yield row;
      row = [];
      if (char === "\r" && text[index + 1] === "\n") index++;
    }
    fieldStart = index + 1;
    keepField = row.length < maxColumns;
  }
  if (row.length || fieldStart < text.length) {
    if (keepField) row.push(field);
    yield row;
  }
}

export function parseCsv(text: string): string[][] {
  return Array.from(csvRows(text));
}
