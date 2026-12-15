export interface CalendarEvent {
  /** Stable per occurrence: the source's UID plus the start time. */
  key: string;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  location?: string;
  /** Which configured source it came from. */
  source: string;
}

/** Where Keitra reads the user's schedule from. Swappable: ICS (file or URL) or a host command. */
export interface CalendarSource {
  readonly name: string;
  events(from: Date, to: Date): Promise<CalendarEvent[]>;
}
