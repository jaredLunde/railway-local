// Terminal output. Colour is on for a TTY (or FORCE_COLOR) and off under
// NO_COLOR, so piped output and CI logs stay plain.
const useColor = !process.env.NO_COLOR && (process.stdout.isTTY || Boolean(process.env.FORCE_COLOR));

const wrap = (open: number, close: number) => (text: string) => (useColor ? `\x1b[${open}m${text}\x1b[${close}m` : text);

export const c = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  red: wrap(31, 39),
  green: wrap(32, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  magenta: wrap(35, 39),
  cyan: wrap(36, 39),
};

export const sym = {
  ok: c.green("✓"),
  fail: c.red("✗"),
  warn: c.yellow("!"),
  dot: c.dim("·"),
  arrow: c.dim("→"),
  add: c.green("+"),
  change: c.yellow("~"),
  remove: c.red("-"),
  clock: c.magenta("◷"),
};

export function out(text = ""): void {
  process.stdout.write(`${text}\n`);
}

const ANSI = /\x1b\[[0-9;]*m/g;

export function width(text: string): number {
  return text.replace(ANSI, "").length;
}

export function pad(text: string, size: number): string {
  return text + " ".repeat(Math.max(0, size - width(text)));
}

/** Rows as aligned columns, two spaces apart, indented. */
export function table(rows: string[][], indent = "  "): string {
  if (rows.length === 0) return "";
  const columns = Math.max(...rows.map(row => row.length));
  const sizes = Array.from({ length: columns }, (_unused, column) => Math.max(...rows.map(row => width(row[column] ?? ""))));
  return rows
    .map(row => indent + row.map((cell, column) => (column === row.length - 1 ? cell : pad(cell, sizes[column]!))).join("  ").trimEnd())
    .join("\n");
}

export function duration(ms: number): string {
  if (ms < 999.5) return `${Math.round(ms)}ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  // Rounded to whole seconds FIRST, then split: the minutes floored and the seconds rounded apart printed 179.6 s as "2m60s".
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

export function heading(text: string): void {
  out();
  out(c.bold(text));
}

export function mask(value: string): string {
  if (value.length <= 8) return "•".repeat(value.length);
  return `${value.slice(0, 3)}${"•".repeat(6)}${value.slice(-2)}`;
}
