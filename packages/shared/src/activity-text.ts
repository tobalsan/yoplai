type ActivityTextPart = { type: "text" | "activity"; text: string };

export function splitActivityText(
  text: string,
  { toolFollows, streaming = false }: { toolFollows: boolean; streaming?: boolean },
): ActivityTextPart[] {
  const parts: ActivityTextPart[] = [];
  let visible = "";
  let blanks: string[] = [];
  let fence: string | undefined;
  let holding = false;
  let skipBlank = false;

  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const body = line.replace(/\r?\n$/, "");
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(body);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = undefined;
    }
    const candidate = !fence && body.startsWith("» ") ? body.slice(2) : undefined;
    const label = candidate?.trim().replace(/[.…]+$/, "").trimEnd();
    const fits = label !== undefined && [...label].length <= 100 && !candidate?.includes("```");
    if (streaming && !line.endsWith("\n") && !fence && (body === "»" || body === "»\r" || fits)) break;
    if (fits && label && (toolFollows || streaming)) {
      skipBlank = !blanks.length;
      blanks.pop();
      if (!holding) {
        visible += blanks.join("");
        if (visible) parts.push({ type: "text", text: visible });
        visible = "";
      }
      blanks = [];
      parts.push({ type: "activity", text: label });
      holding = streaming;
      continue;
    }
    if (!holding) {
      if (!body.trim()) {
        if (!skipBlank) blanks.push(line);
      } else {
        visible += blanks.join("") + (fits && label ? line.slice(2) : line);
        blanks = [];
      }
    }
    skipBlank = false;
  }

  if (!streaming) visible += blanks.join("");
  if (visible) parts.push({ type: "text", text: visible });
  return parts;
}
