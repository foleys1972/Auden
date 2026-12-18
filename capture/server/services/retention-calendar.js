'use strict';

const DAY_MS = 86400000;

function addCalendarYears(value, years) {
  const start = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(start.getTime())) throw new TypeError('start must be a valid date');
  if (!Number.isInteger(years) || years < 0 || years > 100) throw new RangeError('years must be an integer from 0 to 100');

  const month = start.getUTCMonth();
  const day = start.getUTCDate();
  const targetYear = start.getUTCFullYear() + years;
  const lastDay = new Date(Date.UTC(targetYear, month + 1, 0)).getUTCDate();
  const result = new Date(start);
  result.setUTCFullYear(targetYear, month, Math.min(day, lastDay));
  if (day > lastDay) result.setUTCDate(result.getUTCDate() + 1);
  return result;
}

function calendarYearsDays(start, years) {
  return Math.round((addCalendarYears(start, years).getTime() - new Date(start).getTime()) / DAY_MS);
}

module.exports = { addCalendarYears, calendarYearsDays };
