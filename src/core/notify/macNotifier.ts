import { execFile } from "node:child_process";
import type { Notifier } from "./notifier.js";

function escapeForAppleScript(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Sends a macOS notification via `osascript`. Fails silently (logs to stderr) off macOS or if osascript is missing. */
export class MacNotifier implements Notifier {
  notify(title: string, message: string): void {
    const script = `display notification "${escapeForAppleScript(message)}" with title "${escapeForAppleScript(title)}"`;
    execFile("osascript", ["-e", script], (err) => {
      if (err) {
        console.error(`[keitra] notification failed: ${err.message}`);
      }
    });
  }
}
