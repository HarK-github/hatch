// Warning signs in plain English. Shared by the web app and the CLI so both say the same thing.
import type { Alarm } from "./hatch.ts";

export type Words = { title: string; why: string; value?: number; unit?: string };

export function words(kind: string, asset: string | null, bps: number | null): Words {
  const pct = bps == null ? undefined : bps / 100;
  switch (kind) {
    case "OracleJump":
      return { title: `The price of ${asset} jumps more than`, value: pct, unit: "% in one update", why: "A sudden fake price is how the YieldBlox pool was robbed. The price came first; the theft followed minutes later." };
    case "Utilization":
      return { title: `More than`, value: pct, unit: `% of the pool's ${asset} is lent out`, why: "At 100% nobody can withdraw. Leave while there's still cash." };
    case "PoolStatus":
      return { title: "The pool is frozen or put on hold", why: "Pools are paused when something is wrong." };
    case "CodeChanged":
      return { title: "The pool's price source is replaced with different code", why: "Swapped code can let someone take the pool's money." };
    case "AmmLoss":
      return { title: "Your share of the pool loses more than", value: pct, unit: "% without any trading", why: "Normal trades never lower it. Only a bug or a drain does." };
    case "RegistryAlarm":
      return { title: "The protocol's own team reports a hack", why: "Relies on the team's alert. Off by default." };
  }
  return { title: kind, why: "" };
}

export const sentence = (w: Words) => (w.value != null ? `${w.title} ${w.value}${w.unit}` : w.title);

/** An alarm being built (SDK form). */
export function alarmWords(a: Alarm, sym: (address: string) => string): Words {
  switch (a.kind) {
    case "OracleJump":
      return words(a.kind, "stellar" in a.asset ? sym(a.asset.stellar) : a.asset.other, a.maxBps);
    case "Utilization":
      return words(a.kind, sym(a.asset), a.maxBps);
    case "AmmLoss":
      return words(a.kind, null, a.maxBps);
    default:
      return words(a.kind, null, null);
  }
}

/** An alarm as stored on-chain, decoded with scValToNative. */
export function storedWords(a: any[], sym: (address: string) => string): Words {
  const [kind, , x, y] = a;
  if (kind === "OracleJump") return words(kind, x[0] === "Stellar" ? sym(x[1]) : x[1], y);
  if (kind === "Utilization") return words(kind, sym(x), y);
  if (kind === "AmmLoss") return words(kind, null, x);
  return words(kind, null, null);
}
