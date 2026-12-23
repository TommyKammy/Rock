import { Temporal } from '@js-temporal/polyfill';
const months = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');
const weekdays = 'SUN MON TUE WED THU FRI SAT'.split(' ');
function field(source, low, high, names) {
    if (source === '*')
        return null;
    const invalid = () => new Error('Invalid cron field: ' + source);
    function bound(token) {
        const value = /^\d{1,2}$/.test(token) ? Number(token) : (names?.indexOf(token.toUpperCase()) ?? -1) + low;
        if (value < low || value > high)
            throw invalid();
        return value;
    }
    const values = new Set();
    for (const part of source.split(',')) {
        const match = /^(\*|[a-z\d]+)(?:-([a-z\d]+))?(?:\/(\d{1,2}))?$/i.exec(part);
        if (!match)
            throw invalid();
        const [, start, stop, stride] = match;
        const step = Number(stride ?? 1);
        if (step < 1 || step > high - low + 1)
            throw invalid();
        if ((start === '*' && stop) || (start !== '*' && stride && !stop))
            throw invalid();
        const first = start === '*' ? low : bound(start);
        const last = start === '*' ? high : stop ? bound(stop) : first;
        if (last < first)
            throw invalid();
        for (let n = first; n <= last; n += step)
            values.add(names === weekdays ? n % 7 : n);
    }
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length === 1 ? sorted[0] : sorted;
}
function matches(field, value) {
    return field === null || (Array.isArray(field) ? field.includes(value) : field === value);
}
export function scheduleFor(node) {
    const { mode = 'interval', intervalSeconds = 60, cron, timezone } = node.parameters;
    if (mode === 'interval') {
        if (typeof intervalSeconds !== 'number' ||
            !Number.isSafeInteger(intervalSeconds) ||
            intervalSeconds < 1 ||
            intervalSeconds > 31_536_000)
            throw new Error('Interval must be 1–31536000 whole seconds');
        return { intervalMs: intervalSeconds * 1000 };
    }
    if (mode !== 'cron' ||
        typeof cron !== 'string' ||
        typeof timezone !== 'string' ||
        !timezone ||
        /^[+-]/.test(timezone)) {
        throw new Error('Cron requires a five-field expression and an explicit named time zone');
    }
    // Validate the host's IANA time-zone support before changing the active revision.
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    if (cron.length > 1024)
        throw new Error('Cron expression is too long');
    const fields = cron.trim().split(/\s+/);
    if (fields.length !== 5)
        throw new Error('Expected five cron fields');
    const minute = field(fields[0], 0, 59), hour = field(fields[1], 0, 23), day = field(fields[2], 1, 31), month = field(fields[3], 1, 12, months), weekday = field(fields[4], 0, 7, weekdays);
    if (day !== null && weekday !== null)
        throw new Error('Choose day of month or weekday');
    if (day !== null && month !== null) {
        const earliest = Array.isArray(day) ? day[0] : day;
        const possible = (Array.isArray(month) ? month : [month]).some(m => earliest <= Temporal.PlainDate.from({ year: 2000, month: m, day: 1 }).daysInMonth);
        if (!possible)
            throw new Error('Impossible cron date');
    }
    const extended = fields.some(value => !/^(\*|\d{1,2})$/.test(value)) || fields[4] === '7';
    return { timezone, minute, hour, day, month, weekday, ...(extended && { expression: fields.join(' ') }) };
}
// One canonical instant per matching wall minute. An earlier disambiguation resolves a fold
// to its first occurrence. In a gap the resulting wall time differs and is discarded.
function calendarTime(cron, anchor, direction) {
    let local = Temporal.Instant.fromEpochMilliseconds(anchor).toZonedDateTimeISO(cron.timezone);
    // Inside the second pass of a fold the latest canonical minute may be *later*
    // on the wall clock. Start at the last minute before the clock rolled back.
    if (local.toPlainDateTime().toZonedDateTime(cron.timezone, { disambiguation: 'earlier' }).epochMilliseconds < anchor) {
        const transition = local.add({ nanoseconds: 1 }).getTimeZoneTransition('previous');
        if (transition)
            local = transition.subtract({ nanoseconds: 1 });
    }
    let date = local.toPlainDate();
    for (let days = 0; days < 366 * 12; days++, date = date.add({ days: direction })) {
        if (!matches(cron.day, date.day) || !matches(cron.month, date.month) || !matches(cron.weekday, date.dayOfWeek % 7))
            continue;
        const startHour = days === 0 ? local.hour : direction === 1 ? 0 : 23;
        for (let hour = startHour; hour >= 0 && hour < 24; hour += direction) {
            if (!matches(cron.hour, hour))
                continue;
            const startMinute = days === 0 && hour === local.hour ? local.minute : direction === 1 ? 0 : 59;
            for (let minute = startMinute; minute >= 0 && minute < 60; minute += direction) {
                if (!matches(cron.minute, minute))
                    continue;
                const wall = date.toPlainDateTime({ hour, minute });
                const instant = wall.toZonedDateTime(cron.timezone, { disambiguation: 'earlier' });
                if (!wall.equals(instant.toPlainDateTime()))
                    continue;
                const time = instant.epochMilliseconds;
                if (direction === 1 ? time > anchor : time <= anchor)
                    return time;
            }
        }
    }
    throw new Error('Cron occurrence outside supported calendar range');
}
export function nextTime(schedule, after) {
    return 'intervalMs' in schedule ? after + schedule.intervalMs : calendarTime(schedule, after, 1);
}
export function latestDue(schedule, firstDue, now) {
    if (now === firstDue)
        return firstDue;
    return 'intervalMs' in schedule
        ? firstDue + Math.floor((now - firstDue) / schedule.intervalMs) * schedule.intervalMs
        : calendarTime(schedule, now, -1);
}
//# sourceMappingURL=schedule.js.map