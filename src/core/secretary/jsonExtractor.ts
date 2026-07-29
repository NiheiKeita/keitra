/**
 * Extracts a JSON object from an LLM text response that may have stray prose
 * or Markdown code fences around it. Returns null if no parseable object is
 * found (the caller decides whether to retry).
 */
export function extractJson(text: string): unknown | null {
  const trimmed = text.trim();
  const attempts = [trimmed, stripCodeFence(trimmed), firstBalancedObject(trimmed)].filter(
    (s): s is string => s !== null,
  );
  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate);
    } catch {
      continue;
    }
  }
  return null;
}

function stripCodeFence(text: string): string | null {
  const match = /```(?:json)?\s*([\s\S]*?)\s*```/.exec(text);
  return match ? match[1]!.trim() : null;
}

function firstBalancedObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}
