// Tier 2: an LLM reads a pool's public facts and gives a verdict. It can only
// tighten: STOP_MOVES_IN keeps vaults from moving in, WARN_USERS shows a warning.
// It can never move money or trigger an exit. Every verdict is signed on-chain with
// the sha256 of the exact facts it read, and the facts are saved next to it, so
// anyone can check what the model saw.
// Off unless ANTHROPIC_API_KEY is set (or, after `ant auth login`, HATCH_REVIEW=1).
import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";

export const VERDICTS = ["FINE", "WATCH", "STOP_MOVES_IN", "WARN_USERS"] as const;
export type Verdict = { verdict: number; note: string };

const SYSTEM = `You review one lending pool on Stellar (Blend V2) for a vault that moves people's deposits between pools and pulls them out when something looks wrong.
You get the pool's public on-chain facts as JSON: its status code (0-1 active, 2-3 on ice, 4-5 frozen, 6 setup), each reserve's supplied and borrowed amounts and utilization, oracle prices, the change since the last snapshot, and whether its code changed.
Pick one verdict:
0 FINE: nothing unusual.
1 WATCH: something is worth watching, but no action.
2 STOP_MOVES_IN: new money should not move into this pool for now (e.g. utilization near the cap, a price feed that stopped updating, a sudden large change you cannot explain).
3 WARN_USERS: depositors should look at this pool now (e.g. a price far from the others, bad debt, code changed).
Your verdict cannot move anyone's money; the vault's own rules decide exits. Do not raise a verdict without a concrete reason in the facts. The note is shown to users: one or two plain-English sentences, no jargon, under 200 characters, naming the fact that drove the verdict.`;

const SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "integer", enum: [0, 1, 2, 3] },
    note: { type: "string" },
  },
  required: ["verdict", "note"],
  additionalProperties: false,
};

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export const factsHash = (facts: unknown) => createHash("sha256").update(canonicalJson(facts)).digest();

// || not ??: Docker Compose passes an unset setting as an empty string
export const REVIEW_MODEL = process.env.HATCH_REVIEW_MODEL || "claude-opus-5-6";

export function reviewerEnabled() {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE || process.env.HATCH_REVIEW === "1");
}

let client: Anthropic | null = null;

/** Ask the model for a verdict on `facts`. Returns null if it declined or failed. */
export async function review(facts: unknown): Promise<Verdict | null> {
  client ??= new Anthropic({ timeout: 120_000 });
  try {
    const useFallback = process.env.HATCH_REVIEW_FALLBACK === "1";
    const req: Record<string, unknown> = {
      model: REVIEW_MODEL,
      max_tokens: 16000,
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: "user", content: canonicalJson(facts) }],
    };
    if (useFallback) {
      req.betas = ["server-side-fallback-2026-07-01"];
      req.fallbacks = "default";
    }
    const res: any = await client.beta.messages.create(req as any);
    if (res.stop_reason !== "end_turn") {
      console.error(`review: no verdict (${res.stop_reason})`);
      return null;
    }
    const text = res.content.find((b: any) => b.type === "text")?.text ?? "";
    const v = JSON.parse(text);
    // the contract rejects anything else too; check here so a bad reply costs nothing
    if (!Number.isInteger(v.verdict) || v.verdict < 0 || v.verdict > 3 || typeof v.note !== "string") return null;
    return { verdict: v.verdict, note: v.note.slice(0, 200) };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) console.error("review: the AI API refused the key; no review this time");
    else if (e instanceof Anthropic.RateLimitError) console.error("review: rate limited, will retry next round");
    else if (e instanceof Anthropic.APIError) console.error(`review: API error ${e.status}: ${e.message}`);
    else console.error("review failed:", (e as any)?.message ?? e);
    return null;
  }
}
