/** Image format sniffing, resizing, and SVG rasterizing for saved portraits. */

const WEBP_QUALITY = 0.85;
const MAX_RASTER_SIDE = 16_384;
const MAX_RASTER_PIXELS = 50_000_000;
const DEFAULT_SVG_PX = 512;
const MAX_SVG_PX = 2048;

export type PortraitFormat = "png" | "jpg" | "gif" | "webp" | "avif" | "bmp" | "ico" | "svg";

const MIME_BY_FORMAT: Record<PortraitFormat, string> = {
	png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp",
	avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml",
};

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const ENTITY_BYTES = [0x3c, 0x21, 0x65, 0x6e, 0x74, 0x69, 0x74, 0x79]; // "<!entity"

export interface ImageBitmapLike { width: number; height: number; close: () => void; }
export interface CanvasLike {
	width: number; height: number;
	getContext(contextId: "2d"): { drawImage(image: ImageBitmapLike, dx: number, dy: number, dw: number, dh: number): void } | null;
	toBlob(callback: (blob: Blob | null) => void, type?: string, quality?: number): void;
}
export interface EncodedImage { data: ArrayBuffer; ext: string; }
export type ProcessedImage = { status: "ok"; image: EncodedImage } | { status: "refused" | "blocked" };
export interface ImageCodec {
	decodeImage: (blob: Blob) => Promise<ImageBitmapLike>;
	createCanvas: () => CanvasLike;
	rasterizeSvg: (rawBytes: ArrayBuffer, maxDim: number) => Promise<EncodedImage | null>;
}

const exceedsDims = (w: number, h: number): boolean =>
	w > MAX_RASTER_SIDE || h > MAX_RASTER_SIDE || w * h > MAX_RASTER_PIXELS;

const ascii = (b: Uint8Array, s: number, e: number): string =>
	b.length < e ? "" : String.fromCharCode(...b.subarray(s, e));

/** Detect image format from magic bytes or leading SVG markup. */
export function detectPortraitType(data: ArrayBuffer): PortraitFormat | null {
	const bytes = new Uint8Array(data);
	if (!bytes.length) return null;
	const view = new DataView(data);
	if (bytes.length >= 8 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) return "png";
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
	const h6 = ascii(bytes, 0, 6);
	if (h6 === "GIF87a" || h6 === "GIF89a") return "gif";
	if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "webp";
	if (bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp") {
		const major = ascii(bytes, 8, 12);
		if (major === "avif" || major === "avis") return "avif";
		if (major === "mif1" || major === "msf1") {
			const sz = view.getUint32(0);
			const end = sz === 0 ? bytes.length : Math.min(sz, bytes.length);
			for (let off = 16; off + 4 <= end; off += 4) {
				const brand = ascii(bytes, off, off + 4);
				if (brand === "avif" || brand === "avis") return "avif";
			}
		}
	}
	if (bytes.length >= 14 && view.getUint16(0) === 0x424d) return "bmp";
	if (bytes.length >= 6 && view.getUint32(0) === 0x00000100) return "ico";
	return looksLikeSvg(utf8Decoder.decode(bytes.subarray(0, 4096))) ? "svg" : null;
}

function looksLikeSvg(head: string): boolean {
	let i = head.startsWith("\uFEFF") ? 1 : 0;
	const len = head.length;
	const skipWs = (p: number) => { while (p < len && /\s/.test(head[p])) p++; return p; };
	while ((i = skipWs(i)) < len) {
		if (head[i] !== "<") return false;
		const pi = head[i + 1] === "?";
		if (pi || head.startsWith("<!--", i)) {
			const term = pi ? "?>" : "-->";
			const end = head.indexOf(term, i + (pi ? 2 : 4));
			if (end < 0) return false;
			i = end + term.length;
		} else if (head.slice(i, i + 9).toLowerCase() === "<!doctype") {
			let j = i + 9;
			if (j >= len || !/\s/.test(head[j])) return false;
			j = skipWs(j);
			if (head.slice(j, j + 3).toLowerCase() !== "svg") return false;
			j += 3;
			if (j < len && !/[\s>[/]/.test(head[j])) return false;
			let depth = 0, quote: string | null = null, closed = false;
			while (j < len) {
				const ch = head[j++];
				if (quote) { if (ch === quote) quote = null; }
				else if (ch === '"' || ch === "'") quote = ch;
				else if (ch === "[") depth++;
				else if (ch === "]" && depth > 0) depth--;
				else if (ch === ">" && depth === 0) { i = j; closed = true; break; }
			}
			if (!closed) return false;
		} else if (head.slice(i, i + 4).toLowerCase() === "<svg") {
			const next = head[i + 4];
			return next === undefined || next === ">" || next === "/" || /\s/.test(next);
		} else return false;
	}
	return false;
}

function hasXmlEntity(data: ArrayBuffer): boolean {
	const b = new Uint8Array(data);
	for (let i = 0, n = b.length - 8; i <= n; i++) {
		if (b[i] !== 0x3c || b[i + 1] !== 0x21) continue;
		let j = 2;
		while (j < 8 && (b[i + j] | 0x20) === ENTITY_BYTES[j]) j++;
		if (j < 8) continue;
		const c = b[i + 8] ?? 0;
		if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95)) return true;
	}
	return false;
}

const scaleToMax = (w: number, h: number, maxSide: number): { width: number; height: number } => {
	const s = maxSide / Math.max(w, h);
	return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
};

async function rasterizeToCanvas(
	createCanvas: () => CanvasLike, source: ImageBitmapLike, width: number, height: number,
): Promise<EncodedImage | null> {
	const canvas = createCanvas();
	canvas.width = width;
	canvas.height = height;
	try {
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		ctx.drawImage(source, 0, 0, width, height);
		const toBlob = (type: string, q?: number) => new Promise<Blob | null>((r) => {
			try { canvas.toBlob(r, type, q); } catch { r(null); }
		});
		const webp = await toBlob("image/webp", WEBP_QUALITY);
		if (webp && webp.size > 0 && (webp.type === "image/webp" || webp.type === "image/png")) {
			return { data: await webp.arrayBuffer(), ext: webp.type === "image/webp" ? "webp" : "png" };
		}
		const png = await toBlob("image/png");
		return png && png.size > 0 ? { data: await png.arrayBuffer(), ext: "png" } : null;
	} finally {
		if (typeof HTMLCanvasElement !== "undefined" && canvas instanceof HTMLCanvasElement) canvas.width = canvas.height = 0;
	}
}

export async function defaultRasterizeSvg(
	rawBytes: ArrayBuffer, maxDim: number, createCanvas: () => CanvasLike, timeoutMs: number, signal?: AbortSignal,
): Promise<EncodedImage | null> {
	if (typeof Image === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null;
	if (signal?.aborted) return null;
	const objectUrl = URL.createObjectURL(new Blob([rawBytes], { type: "image/svg+xml" }));
	let el: HTMLImageElement | null = null;
	try {
		const img = await withTimeout(new Promise<HTMLImageElement>((resolve, reject) => {
			el = new Image();
			el.onload = () => resolve(el!);
			el.onerror = () => reject(new Error("Failed to decode SVG"));
			el.src = objectUrl;
		}), timeoutMs, signal);
		let srcW = img.naturalWidth || 0, srcH = img.naturalHeight || 0;
		const svgTag = utf8Decoder.decode(new Uint8Array(rawBytes, 0, Math.min(4096, rawBytes.byteLength))).match(/<svg\b[^>]*>/i)?.[0] ?? "";
		if (srcW <= 0 || srcH <= 0 || /(?:^|\s)(?:width|height)\s*=\s*["'][^"']*%["']/i.test(svgTag)) {
			const m = svgTag.match(/\bviewBox\s*=\s*["']\s*[^"'\s,]+[\s,]+[^"'\s,]+[\s,]+([\d.e+-]+)[\s,]+([\d.e+-]+)\s*["']/i);
			if (m) {
				const w = parseFloat(m[1]), h = parseFloat(m[2]);
				if (isFinite(w) && isFinite(h) && w > 0 && h > 0) { srcW = w; srcH = h; }
			}
		}
		const clampedMax = maxDim > 0 ? Math.min(maxDim, MAX_SVG_PX) : 0;
		const fallback = clampedMax || DEFAULT_SVG_PX;
		const { width, height } = srcW > 0 && srcH > 0
			? scaleToMax(srcW, srcH, clampedMax || Math.min(Math.max(srcW, srcH), MAX_SVG_PX))
			: { width: fallback, height: fallback };
		if (width <= 0 || height <= 0 || exceedsDims(width, height)) return null;
		if (img.naturalWidth <= 0 || img.naturalHeight <= 0) { img.width = width; img.height = height; }
		return await rasterizeToCanvas(createCanvas, img as unknown as ImageBitmapLike, width, height);
	} finally {
		if (el) { (el as HTMLImageElement).onload = (el as HTMLImageElement).onerror = null; (el as HTMLImageElement).src = ""; }
		URL.revokeObjectURL(objectUrl);
	}
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
	if (signal?.aborted) return Promise.reject(new Error("Aborted"));
	const hasTimeout = timeoutMs > 0 && isFinite(timeoutMs);
	if (!hasTimeout && !signal) return promise;
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => { cleanup(); reject(new Error("Aborted")); };
		const timer = hasTimeout ? setTimeout(() => { cleanup(); reject(new Error("Timeout")); }, timeoutMs) : null;
		const cleanup = () => {
			if (timer !== null) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		promise.then((v) => { cleanup(); resolve(v); }, (e) => { cleanup(); reject(e); });
	});
}

/**
 * Sniff, validate, and downscale a downloaded image to `maxDim` (0 keeps original size).
 * Oversized bitmaps and `<!ENTITY>` declarations are "blocked"; undecodable input is "refused".
 * SVGs are always rasterized so no SVG markup is saved.
 */
export async function processPortraitImage(
	rawBytes: ArrayBuffer, maxDim: number, codec: ImageCodec,
): Promise<ProcessedImage> {
	const format = detectPortraitType(rawBytes);
	if (!format || format === "svg") {
		if (hasXmlEntity(rawBytes)) return { status: "blocked" };
		if (!format) return { status: "refused" };
		try {
			const img = await codec.rasterizeSvg(rawBytes, maxDim);
			return img ? { status: "ok", image: img } : { status: "refused" };
		} catch { return { status: "refused" }; }
	}
	let bitmap: ImageBitmapLike;
	try { bitmap = await codec.decodeImage(new Blob([rawBytes], { type: MIME_BY_FORMAT[format] })); } catch { return { status: "refused" }; }
	try {
		if (!bitmap || bitmap.width <= 0 || bitmap.height <= 0) return { status: "refused" };
		if (exceedsDims(bitmap.width, bitmap.height)) return { status: "blocked" };
		if (maxDim <= 0 || (bitmap.width <= maxDim && bitmap.height <= maxDim)) return { status: "ok", image: { data: rawBytes, ext: format } };
		const { width, height } = scaleToMax(bitmap.width, bitmap.height, maxDim);
		const resized = await rasterizeToCanvas(codec.createCanvas, bitmap, width, height);
		return resized ? { status: "ok", image: resized } : { status: "refused" };
	} finally {
		bitmap.close?.();
	}
}
