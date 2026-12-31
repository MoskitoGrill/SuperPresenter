export function dateValue(value: string) { return new Date(value + 'T00:00:00Z'); }
export function isSunday(value: string) { return dateValue(value).getUTCDay() === 0; }

export function shiftDate(value: string, days: number) {
  const date = dateValue(value);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export const dateLabel = new Intl.DateTimeFormat('cs', { dateStyle: 'full', timeZone: 'UTC' });
const shortDate = new Intl.DateTimeFormat('cs', { day: 'numeric', month: 'numeric', timeZone: 'UTC' });

export function adjacentDates(date: string, events: string[]) {
  const weekday = dateValue(date).getUTCDay();
  const previousSunday = shiftDate(date, -(weekday || 7));
  const nextSunday = shiftDate(date, 7 - weekday);
  const previous = events.filter(day => day > previousSunday && day < date).at(-1) ?? previousSunday;
  const next = events.find(day => day < nextSunday && day > date) ?? nextSunday;
  const label = (day: string, sundayTitle: string) => isSunday(day)
    ? sundayTitle : `Mimonedělní akce ${shortDate.format(dateValue(day))}`;
  return {
    previous, next,
    previousTitle: label(previous, 'Předchozí neděle'),
    nextTitle: label(next, 'Další neděle'),
  };
}
