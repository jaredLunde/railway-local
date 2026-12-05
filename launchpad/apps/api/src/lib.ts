// Pure logic, no I/O and no Bun APIs: the unit tests import this file from Node.
import { createHmac, timingSafeEqual } from "node:crypto";

export const LIMITS = {
  post: 500,
  displayName: 50,
  bio: 160,
  upload: 4 * 1024 * 1024,
  page: 20,
  maxPage: 50,
  timeline: 800,
} as const;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const b64 = (bytes: Buffer | string) => Buffer.from(bytes).toString("base64url");

/** A session token: `<user id>.<expiry, unix seconds>.<hmac>`. Stateless, so any replica can verify it. */
export function signToken(secret: string, userId: number, ttlSeconds = 60 * 60 * 24 * 14, now = Date.now()): string {
  const payload = `${userId}.${Math.floor(now / 1000) + ttlSeconds}`;
  return `${payload}.${b64(createHmac("sha256", secret).update(payload).digest())}`;
}

export function verifyToken(secret: string, token: string | undefined | null, now = Date.now()): number | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [id, expiry, mac] = parts as [string, string, string];
  if (!/^\d{1,15}$/.test(id) || !/^\d{1,12}$/.test(expiry)) return null;
  const expected = Buffer.from(b64(createHmac("sha256", secret).update(`${id}.${expiry}`).digest()));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (Number(expiry) * 1000 < now) return null;
  return Number(id);
}

export const HANDLE = /^[A-Za-z0-9_]{2,20}$/;

export function cleanHandle(input: unknown): string {
  const handle = String(input ?? "").trim().replace(/^@/, "");
  if (!HANDLE.test(handle)) throw new HttpError(422, "invalid_handle", "A handle is 2 to 20 letters, digits or underscores.");
  return handle;
}

export function cleanEmail(input: unknown): string {
  const email = String(input ?? "").trim();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(422, "invalid_email", "That does not look like an email address.");
  return email;
}

/** Trims, normalises line endings, collapses runs of blank lines; counts characters, not bytes. */
export function cleanText(input: unknown, max: number, field: string, required = true): string {
  const text = String(input ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\n{3,}/g, "\n\n").trim();
  const length = [...text].length;
  if (required && length === 0) throw new HttpError(422, `empty_${field}`, `The ${field} is empty.`);
  if (length > max) throw new HttpError(422, `${field}_too_long`, `The ${field} is ${length} characters; the limit is ${max}.`);
  return text;
}

const TAG = /(^|[^\p{L}\p{N}_&#])#([\p{L}_][\p{L}\p{N}_]{0,39})/gu;
const MENTION = /(^|[^A-Za-z0-9_@.])@([A-Za-z0-9_]{2,20})(?![A-Za-z0-9_])/g;

/** Tags in a post, lower-cased, each once, in order of appearance. */
export function extractTags(body: string): string[] {
  const seen = new Set<string>();
  for (const match of body.matchAll(TAG)) seen.add(match[2]!.toLowerCase());
  return [...seen];
}

/** Handles mentioned in a post, as written, each once. */
export function extractMentions(body: string): string[] {
  const seen = new Set<string>();
  for (const match of body.matchAll(MENTION)) seen.add(match[2]!);
  return [...seen];
}

export function pageLimit(input: string | null): number {
  const limit = Number(input ?? LIMITS.page);
  if (!Number.isInteger(limit) || limit < 1) return LIMITS.page;
  return Math.min(limit, LIMITS.maxPage);
}

/** A cursor is the id of the last post on the previous page. */
export function pageCursor(input: string | null): number | null {
  if (input === null || input === "") return null;
  if (!/^\d{1,15}$/.test(input)) throw new HttpError(400, "invalid_cursor", "The cursor is not one this API issued.");
  return Number(input);
}

export interface ImageInfo {
  type: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  ext: "png" | "jpg" | "gif" | "webp";
  width: number;
  height: number;
}

/** Recognises an image by its bytes, never by the name or type the client sent. */
export function sniffImage(bytes: Uint8Array): ImageInfo | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a && ascii(12, 16) === "IHDR") {
    return { type: "image/png", ext: "png", width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length >= 10 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) {
    return { type: "image/gif", ext: "gif", width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  if (bytes.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    const kind = ascii(12, 16);
    if (kind === "VP8X") return { type: "image/webp", ext: "webp", width: 1 + (view.getUint32(24, true) & 0xffffff), height: 1 + ((view.getUint32(27, true)) & 0xffffff) };
    if (kind === "VP8 ") return { type: "image/webp", ext: "webp", width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    if (kind === "VP8L") {
      const bits = view.getUint32(21, true);
      return { type: "image/webp", ext: "webp", width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    return null;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // Walk the segments to the frame header, which holds the size.
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      const marker = bytes[offset + 1]!;
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker >= 0xd0 && marker <= 0xd9) {
        offset += 2;
        continue;
      }
      const length = view.getUint16(offset + 2);
      const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (frame) return { type: "image/jpeg", ext: "jpg", width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
      offset += 2 + length;
    }
    return null;
  }
  return null;
}

const MEDIA_KEY = /^(posts|avatars)\/\d+\/[a-z0-9]{8,40}\.(png|jpg|gif|webp)$/;

export function isMediaKey(key: string): boolean {
  return MEDIA_KEY.test(key);
}

export function mediaType(key: string): string {
  const ext = key.slice(key.lastIndexOf(".") + 1);
  return ext === "png" ? "image/png" : ext === "jpg" ? "image/jpeg" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "application/octet-stream";
}

/** The host of a connection URL, for status output: never the credentials. */
export function hostOf(url: string | undefined): string {
  if (!url) return "not set";
  try {
    const parsed = new URL(url);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return "unparseable";
  }
}

/** Splits a pending migration into steps at lines of the form `-- step: <name>`. */
export function splitSteps(text: string): Array<{ name: string; sql: string }> {
  const steps: Array<{ name: string; lines: string[] }> = [];
  let current: { name: string; lines: string[] } = { name: "all", lines: [] };
  let named = false;
  for (const line of text.split("\n")) {
    const marker = line.match(/^--\s*step:\s*(.+?)\s*$/);
    if (marker) {
      if (named || current.lines.some(existing => existing.trim() && !existing.trim().startsWith("--"))) steps.push(current);
      current = { name: marker[1]!, lines: [] };
      named = true;
    } else {
      current.lines.push(line);
    }
  }
  steps.push(current);
  return steps.map(step => ({ name: step.name, sql: step.lines.join("\n").trim() })).filter(step => step.sql.split("\n").some(line => line.trim() && !line.trim().startsWith("--")));
}
