/** Minimal RFC 4180 CSV serializer — no dependency needed for this. */
export function toCsv(rows: Array<Record<string, string | number | boolean>>): string {
  if (rows.length === 0) return "";

  const headers = Object.keys(rows[0]);
  const lines = [headers.map(quote).join(",")];

  for (const row of rows) {
    lines.push(headers.map((h) => quote(row[h])).join(","));
  }

  return lines.join("\r\n") + "\r\n";
}

function quote(value: string | number | boolean | undefined): string {
  let str = value === undefined ? "" : String(value);
  // A value from the tenant can be any text. Opened in a spreadsheet, one that starts like a formula
  // would be run as one — written with a leading apostrophe it is shown as the text it is.
  if (/^[=+@\t\r]|^-(?![\d.])/.test(str)) str = `'${str}`;
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}
