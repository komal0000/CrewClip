// "Auto" model for Claude: picks the cheapest tier likely to do a message well, from the message alone. Fixed,
// readable rules instead of a model call, so routing adds no latency or cost and the window can say why it chose.
// shortcut: keyword rules tuned on a small labelled set (route.test.ts); grow that set from real misroutes.
export type Tier = "haiku" | "sonnet" | "opus";

// Work that needs planning or reasoning across many parts.
const deep = /\b(plan|design|architect\w*|refactor\w*|restructur\w*|migrat\w*|investigat\w*|root cause|trade-?offs?|think through|end to end|across|whole codebase|entire codebase|whole (?:app|repo|project)|security (?:review|audit|issues?))\b/i;
// A question or a one-step mechanical edit.
const quick = /^(?:what|where|which|who|when|how (?:do|does|is|can)|explain|list)\b|\b(?:typo|rename|unused import|format this)\b/i;

export function route(prompt: string): { model: Tier; why: string } {
  const p = prompt.trim();
  if (p.length > 1500) return { model: "opus", why: "long brief" };
  if (deep.test(p)) return { model: "opus", why: "planning, debugging or work across many parts" };
  if (p.length <= 160 && quick.test(p)) return { model: "haiku", why: "short question or one-step edit" };
  return { model: "sonnet", why: "everyday coding" };
}
