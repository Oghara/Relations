/** Remote URL filtering and vault path/name helpers for saved portraits. */
import { normalizePath } from "obsidian";

const DEFAULT_PORTRAIT_FOLDER = "Relations Portraits";
const MAX_BASENAME_GRAPHEMES = 60;
const MAX_BASENAME_BYTES = 180;
const utf8Encoder = new TextEncoder();

type SegmenterLike = { segment(t: string): Iterable<{ segment: string }> };
const SegmenterCtor = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: "grapheme" }) => SegmenterLike }).Segmenter;
const graphemeSegmenter = typeof SegmenterCtor === "function" ? new SegmenterCtor(undefined, { granularity: "grapheme" }) : null;

/** Normalize portrait folder path; fall back to default if empty, root, `.`/`..`, or wikilink-unsafe. */
export function normalizePortraitFolder(folder: string): string {
	const norm = normalizePath((folder ?? "").trim()).replace(/^\/+|\/+$/g, "");
	return !norm || norm.split("/").some((s) => s === "." || s === ".." || /[#^[\]|]/.test(s))
		? DEFAULT_PORTRAIT_FOLDER : norm;
}

/**
 * Best-effort filter for obviously local `http(s)` targets (localhost, private/link-local IP literals,
 * single-label hosts). Not an SSRF boundary: `requestUrl` follows redirects and resolves DNS unchecked.
 */
export function isSafeRemoteUrl(rawUrl: string): boolean {
	let parsed: URL;
	try { parsed = new URL(rawUrl.trim()); } catch { return false; }
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
	if (!host || /^(?:localhost|.*\.(?:localhost|local|internal|home\.arpa))$/.test(host)) return false;
	if (host.startsWith("[") && host.endsWith("]")) {
		const a = host.slice(1, -1);
		return !a.startsWith("::") && !/^64:ff9b(?::1)?:/.test(a) && !/^(?:f[cd][0-9a-f]{2}|fe[89a-f][0-9a-f]|ff[0-9a-f]{2}):/.test(a);
	}
	const parts = host.split(".");
	if (parts.length === 4 && parts.every((s) => /^\d{1,3}$/.test(s) && Number(s) <= 255)) {
		const [a, b, c] = parts.map(Number);
		return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
			(a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && c === 0))) ||
			(a === 198 && (b === 18 || b === 19)));
	}
	return host.includes(".");
}

export function stripUrlFragment(url: string): string {
	const idx = url.indexOf("#");
	return idx >= 0 ? url.slice(0, idx) : url;
}

export function sanitizePortraitBasename(noteBasename: string): string {
	const cleaned = (noteBasename ?? "")
		// eslint-disable-next-line no-control-regex
		.replace(/[\x00-\x1f\\/:*?"<>|#^[\]]/g, "")
		.replace(/^[\s.]+|[.\s]+$/g, "");
	let out = "", count = 0, byteLen = 0;
	for (const g of graphemeSegmenter?.segment(cleaned) ?? cleaned) {
		if (count++ >= MAX_BASENAME_GRAPHEMES) break;
		const seg = typeof g === "string" ? g : g.segment;
		const segBytes = utf8Encoder.encode(seg).length;
		if (byteLen + segBytes > MAX_BASENAME_BYTES) break;
		out += seg;
		byteLen += segBytes;
	}
	return out.replace(/[.\s]+$/, "") || "portrait";
}
