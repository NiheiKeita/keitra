import { execFile } from "node:child_process";
import { MacNotifier } from "./macNotifier.js";
import { NoopNotifier, type Notifier } from "./notifier.js";

/** Sends a notification with `notify-send` (most Linux desktops). Fails silently without one. */
export class LinuxNotifier implements Notifier {
  notify(title: string, message: string): void {
    execFile("notify-send", ["--app-name=Keitra", title, message], () => undefined);
  }
}

/** The desktop notifier for this platform, or one that does nothing when turned off. */
export function desktopNotifier(enabled: boolean, platform: NodeJS.Platform = process.platform): Notifier {
  if (!enabled) return new NoopNotifier();
  if (platform === "darwin") return new MacNotifier();
  if (platform === "linux") return new LinuxNotifier();
  return new NoopNotifier();
}
