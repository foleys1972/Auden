'use strict';
/**
 * CSV for spreadsheets (RFC 4180, UTF-8 with a byte-order mark so Excel reads accents and £ correctly).
 * A cell that starts with = + - @ or a tab/CR is prefixed with ' so a spreadsheet shows it as text rather than
 * running it as a formula (CSV injection): party names and notes come from outside the bank.
 */

const RISKY = /^[=+\-@\t\r]/;

function cell(v) {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (RISKY.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function line(values) {
  return `${values.map(cell).join(',')}\r\n`;
}

/** Start a CSV download: headers, BOM and the column names. */
function start(res, fileName, columns) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/[^\w.-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.write(`\uFEFF${line(columns.map((c) => c.label))}`);
}

/** Write rows, waiting for the client when its buffer is full (large exports). */
async function rows(res, columns, list) {
  for (const r of list) {
    if (!res.write(line(columns.map((c) => c.value(r))))) {
      await new Promise((ok) => {
        const done = () => { res.off('drain', done); res.off('close', done); ok(); };
        res.on('drain', done);
        res.on('close', done);
      });
      if (res.destroyed) return false;
    }
  }
  return !res.destroyed;
}

/** File name stamp: 2026-12-18-1432 (UTC). */
function stamp(d = new Date()) {
  return d.toISOString().slice(0, 16).replace('T', '-').replace(':', '');
}

module.exports = { cell, line, start, rows, stamp };
