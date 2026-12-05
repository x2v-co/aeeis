/**
 * The deployment's own day. Runs and Bots are told the date in this time zone, so anything that compares against
 * "today" (a memory's validUntil) has to use the same one, or the two disagree between local and UTC midnight.
 */
export function deploymentTimeZone(zone = process.env.AEEIS_TIMEZONE || 'Asia/Shanghai'): string {
  try { new Intl.DateTimeFormat('en-CA', { timeZone: zone }); return zone; } catch { return 'UTC'; }
}

/** `YYYY-MM-DD` of `at` in the deployment time zone. */
export function localDate(at: number | string | Date, zone = deploymentTimeZone()): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(at)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
