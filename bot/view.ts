// Watch a running watcher's live screen. The watcher writes its state to a file each round;
// this animates it. With Docker:  docker compose exec watcher node bot/view.ts   (Ctrl+C to leave)
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { screen, type WatchState } from "./screen.ts";

const FILE = process.env.HATCH_STATUS ?? path.join(tmpdir(), "hatch-watcher.json");
let s: (WatchState & { at: number }) | null = null;
let frame = 0;
process.stdout.write("\x1b[?25l");
process.on("exit", () => process.stdout.write("\x1b[?25h\n"));
process.on("SIGINT", () => process.exit(0));
setInterval(() => {
  try {
    s = JSON.parse(readFileSync(FILE, "utf8"));
  } catch {
    /* keep the last good state */
  }
  const body = s
    ? screen({ ...s, live: s.live && Date.now() - s.at < 120_000 }, frame++)
    : `No watcher state at ${FILE} yet. Is the watcher running? (it writes one every ~5 s)`;
  process.stdout.write("\x1b[H\x1b[2J" + body);
}, 200);
