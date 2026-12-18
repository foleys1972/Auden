'use strict';

const assert = require('assert');
const { addCalendarYears, calendarYearsDays } = require('../../server/services/retention-calendar');

const leapDay = new Date('2024-02-29T12:34:56.789Z');
assert.strictEqual(addCalendarYears(leapDay, 1).toISOString(), '2025-03-01T12:34:56.789Z');
assert.strictEqual(addCalendarYears(leapDay, 4).toISOString(), '2028-02-29T12:34:56.789Z');
assert.strictEqual(calendarYearsDays(new Date('2023-03-01T00:00:00.000Z'), 5), 1827);
assert.strictEqual(calendarYearsDays(leapDay, 5), 1827);
assert.throws(() => addCalendarYears('not a date', 5), TypeError);
assert.throws(() => addCalendarYears(leapDay, -1), RangeError);

console.log('Calendar retention tests passed');
