/**
 * Outlook and Exchange write TZIDs with Windows zone names ("Tokyo Standard
 * Time") or display names ("(UTC+09:00) Osaka, Sapporo, Tokyo"), which Intl
 * does not know. This maps the common ones to IANA names (from CLDR's
 * windowsZones, the "001" territory).
 */
const WINDOWS_TO_IANA: Record<string, string> = {
  "Dateline Standard Time": "Etc/GMT+12",
  "UTC-11": "Etc/GMT+11",
  "Hawaiian Standard Time": "Pacific/Honolulu",
  "Alaskan Standard Time": "America/Anchorage",
  "Pacific Standard Time (Mexico)": "America/Tijuana",
  "Pacific Standard Time": "America/Los_Angeles",
  "US Mountain Standard Time": "America/Phoenix",
  "Mountain Standard Time (Mexico)": "America/Mazatlan",
  "Mountain Standard Time": "America/Denver",
  "Central America Standard Time": "America/Guatemala",
  "Central Standard Time": "America/Chicago",
  "Central Standard Time (Mexico)": "America/Mexico_City",
  "Canada Central Standard Time": "America/Regina",
  "SA Pacific Standard Time": "America/Bogota",
  "Eastern Standard Time": "America/New_York",
  "Eastern Standard Time (Mexico)": "America/Cancun",
  "US Eastern Standard Time": "America/Indianapolis",
  "Venezuela Standard Time": "America/Caracas",
  "Atlantic Standard Time": "America/Halifax",
  "SA Western Standard Time": "America/La_Paz",
  "Pacific SA Standard Time": "America/Santiago",
  "Newfoundland Standard Time": "America/St_Johns",
  "E. South America Standard Time": "America/Sao_Paulo",
  "Argentina Standard Time": "America/Buenos_Aires",
  "SA Eastern Standard Time": "America/Cayenne",
  "Greenland Standard Time": "America/Godthab",
  "UTC-02": "Etc/GMT+2",
  "Azores Standard Time": "Atlantic/Azores",
  "Cape Verde Standard Time": "Atlantic/Cape_Verde",
  UTC: "UTC",
  "Coordinated Universal Time": "UTC",
  "GMT Standard Time": "Europe/London",
  "Greenwich Standard Time": "Atlantic/Reykjavik",
  "Morocco Standard Time": "Africa/Casablanca",
  "W. Europe Standard Time": "Europe/Berlin",
  "Central Europe Standard Time": "Europe/Budapest",
  "Romance Standard Time": "Europe/Paris",
  "Central European Standard Time": "Europe/Warsaw",
  "W. Central Africa Standard Time": "Africa/Lagos",
  "GTB Standard Time": "Europe/Bucharest",
  "E. Europe Standard Time": "Europe/Chisinau",
  "Middle East Standard Time": "Asia/Beirut",
  "Egypt Standard Time": "Africa/Cairo",
  "South Africa Standard Time": "Africa/Johannesburg",
  "FLE Standard Time": "Europe/Kiev",
  "Israel Standard Time": "Asia/Jerusalem",
  "Turkey Standard Time": "Europe/Istanbul",
  "Arabic Standard Time": "Asia/Baghdad",
  "Arab Standard Time": "Asia/Riyadh",
  "Russian Standard Time": "Europe/Moscow",
  "E. Africa Standard Time": "Africa/Nairobi",
  "Iran Standard Time": "Asia/Tehran",
  "Arabian Standard Time": "Asia/Dubai",
  "Azerbaijan Standard Time": "Asia/Baku",
  "Georgian Standard Time": "Asia/Tbilisi",
  "Afghanistan Standard Time": "Asia/Kabul",
  "West Asia Standard Time": "Asia/Tashkent",
  "Ekaterinburg Standard Time": "Asia/Yekaterinburg",
  "Pakistan Standard Time": "Asia/Karachi",
  "India Standard Time": "Asia/Calcutta",
  "Sri Lanka Standard Time": "Asia/Colombo",
  "Nepal Standard Time": "Asia/Katmandu",
  "Central Asia Standard Time": "Asia/Almaty",
  "Bangladesh Standard Time": "Asia/Dhaka",
  "Myanmar Standard Time": "Asia/Rangoon",
  "SE Asia Standard Time": "Asia/Bangkok",
  "N. Central Asia Standard Time": "Asia/Novosibirsk",
  "China Standard Time": "Asia/Shanghai",
  "North Asia Standard Time": "Asia/Krasnoyarsk",
  "Singapore Standard Time": "Asia/Singapore",
  "W. Australia Standard Time": "Australia/Perth",
  "Taipei Standard Time": "Asia/Taipei",
  "Ulaanbaatar Standard Time": "Asia/Ulaanbaatar",
  "North Asia East Standard Time": "Asia/Irkutsk",
  "Tokyo Standard Time": "Asia/Tokyo",
  "Korea Standard Time": "Asia/Seoul",
  "Yakutsk Standard Time": "Asia/Yakutsk",
  "Cen. Australia Standard Time": "Australia/Adelaide",
  "AUS Central Standard Time": "Australia/Darwin",
  "E. Australia Standard Time": "Australia/Brisbane",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "West Pacific Standard Time": "Pacific/Port_Moresby",
  "Tasmania Standard Time": "Australia/Hobart",
  "Vladivostok Standard Time": "Asia/Vladivostok",
  "Central Pacific Standard Time": "Pacific/Guadalcanal",
  "New Zealand Standard Time": "Pacific/Auckland",
  "Fiji Standard Time": "Pacific/Fiji",
  "Tonga Standard Time": "Pacific/Tongatapu",
};

/** Cities in display names like "(UTC+09:00) Osaka, Sapporo, Tokyo". */
const DISPLAY_CITY_TO_IANA: Array<[RegExp, string]> = [
  [/Tokyo|Osaka|Sapporo/, "Asia/Tokyo"],
  [/Seoul/, "Asia/Seoul"],
  [/Beijing|Chongqing|Hong Kong|Urumqi/, "Asia/Shanghai"],
  [/Taipei/, "Asia/Taipei"],
  [/Singapore|Kuala Lumpur/, "Asia/Singapore"],
  [/Pacific Time/, "America/Los_Angeles"],
  [/Mountain Time/, "America/Denver"],
  [/Central Time/, "America/Chicago"],
  [/Eastern Time/, "America/New_York"],
  [/Dublin|Edinburgh|Lisbon|London/, "Europe/London"],
  [/Amsterdam|Berlin|Bern|Rome|Stockholm|Vienna/, "Europe/Berlin"],
  [/Brussels|Copenhagen|Madrid|Paris/, "Europe/Paris"],
  [/Sydney|Canberra|Melbourne/, "Australia/Sydney"],
  [/Auckland|Wellington/, "Pacific/Auckland"],
  [/Chennai|Kolkata|Mumbai|New Delhi/, "Asia/Calcutta"],
];

/**
 * The IANA name for a TZID that Intl rejects, or null. Tries the Windows
 * name, then a display name's cities, then its fixed "(UTC±hh:00)" offset
 * (which ignores daylight saving, better than guessing the local zone).
 */
export function ianaFromWindowsZone(tzid: string): string | null {
  const name = tzid.trim().replace(/^"(.*)"$/, "$1");
  const direct = WINDOWS_TO_IANA[name];
  if (direct) return direct;
  const display = /^\(UTC(?:([+-])(\d{2}):(\d{2}))?\)\s*(.*)$/.exec(name);
  if (!display) return null;
  for (const [pattern, zone] of DISPLAY_CITY_TO_IANA) {
    if (pattern.test(display[4] ?? "")) return zone;
  }
  if (!display[1]) return "UTC";
  if (display[3] !== "00") return null;
  const hours = Number(display[2]);
  if (hours === 0) return "UTC";
  // Etc/GMT signs are inverted: UTC+09:00 is Etc/GMT-9.
  return `Etc/GMT${display[1] === "+" ? "-" : "+"}${hours}`;
}
