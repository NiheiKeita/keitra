export interface Notifier {
  notify(title: string, message: string): void;
}

/** Does nothing — used in tests and non-macOS environments. */
export class NoopNotifier implements Notifier {
  notify(_title: string, _message: string): void {}
}
