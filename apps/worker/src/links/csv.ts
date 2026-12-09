// links.csv (the candidate writes it) and links-status.csv (the agent writes it). Kept forgiving: a plain list of links,
// a header row, extra columns, quotes, Excel's BOM and semicolons all work. The agent never writes links.csv.

export interface PastedLink {
  url: string;
  note: string;
  /** 1-based row in links.csv, for messages. */
  row: number;
}

/** Split one CSV line: commas or semicolons, double-quoted cells with "" escapes. */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',' || c === ';' || c === '\t') {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

/** Every row's first http(s) cell is the link; the next non-empty cell (if any) is a note. */
export function parseLinksCsv(text: string): PastedLink[] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const out: PastedLink[] = [];
  lines.forEach((line, i) => {
    if (!line.trim() || line.trim().startsWith('#')) return;
    const cells = splitCsvLine(line);
    const at = cells.findIndex((c) => /^https?:\/\//i.test(c));
    if (at < 0) return; // header row ("url,note") or a stray line
    const note = cells.slice(at + 1).find((c) => c) ?? '';
    out.push({ url: cells[at]!, note, row: i + 1 });
  });
  return out;
}

export interface LinkStatusRow {
  url: string;
  company: string;
  role: string;
  status: string;
  updated: string;
  resume: string;
}

const STATUS_HEADER: (keyof LinkStatusRow)[] = ['url', 'company', 'role', 'status', 'updated', 'resume'];

function cell(v: string): string {
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function formatStatusCsv(rows: LinkStatusRow[]): string {
  return [STATUS_HEADER.join(','), ...rows.map((r) => STATUS_HEADER.map((k) => cell(r[k] ?? '')).join(','))].join('\r\n') + '\r\n';
}

export const LINKS_TEMPLATE = 'url,note\r\n# Paste one job link per row (LinkedIn, Indeed, ZipRecruiter or Google Jobs). Lines starting with # are ignored.\r\n';
