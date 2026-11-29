import { describe, expect, it, vi, beforeEach } from "vitest";
import cytoscape from "cytoscape";
import { App, CachedMetadata, normalizePath, requestUrl, TAbstractFile, TFile, TFolder } from "obsidian";
import { resolveImage } from "../src/graph";
import { createVaultEventHandlers, PortraitCache, PortraitCacheApp, PortraitCacheOptions, savesPortraitFor, validNum } from "../src/portrait-cache";
import { defaultRasterizeSvg, detectPortraitType, type CanvasLike, type ImageBitmapLike } from "../src/portrait-image";
import { isSafeRemoteUrl, normalizePortraitFolder, sanitizePortraitBasename } from "../src/portrait-paths";
import { renderNodePortraits } from "../src/render";
import { DEFAULT_SETTINGS, RelationsSettings } from "../src/types";

vi.mock("obsidian", async (importOriginal) => ({
	...(await importOriginal<typeof import("obsidian")>()),
	requestUrl: vi.fn(),
}));

const mockedRequestUrl = vi.mocked(requestUrl);
const textEncoder = new TextEncoder();
const toBuf = (bytes: Uint8Array): ArrayBuffer =>
	bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
const enc = (s: string): ArrayBuffer => toBuf(textEncoder.encode(s));
const ok = (data: ArrayBuffer, status = 200) => ({ status, headers: {}, arrayBuffer: data, text: "", json: null });
const asReq = <T>(p: Promise<T>) => p as unknown as ReturnType<typeof requestUrl>;
const makeSettings = (overrides: Partial<RelationsSettings> = {}): RelationsSettings =>
	({ ...DEFAULT_SETTINGS, saveRemotePortraits: true, ...overrides });

function deferred<T = void>() {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((r) => { resolve = r; });
	return { promise, resolve };
}

async function urlHash(url: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(url)));
	return Array.from(digest.subarray(0, 6), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function resolvePortrait(cache: PortraitCache, notePath: string, rawUrl: string): Promise<string | null> {
	const outcome = await cache.resolvePortraitOutcome(notePath, rawUrl);
	return outcome.status === "saved" ? outcome.resourceUrl : null;
}

async function withCy(
	elements: cytoscape.ElementDefinition[],
	fn: (cy: cytoscape.Core) => Promise<void>,
): Promise<void> {
	const cy = cytoscape({ headless: true, styleEnabled: true, elements });
	try { await fn(cy); } finally { cy.destroy(); }
}

function makePng(width = 256, height = 256): Uint8Array {
	const buf = new ArrayBuffer(24);
	const bytes = new Uint8Array(buf);
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	bytes.set(textEncoder.encode("IHDR"), 12);
	new DataView(buf).setUint32(16, width, false);
	new DataView(buf).setUint32(20, height, false);
	return bytes;
}

const PNG_BYTES = makePng(256, 256);
const GIF_BYTES = textEncoder.encode("GIF89a\x01\x00\x01\x00\x00\x00\x00;");
const JPEG_BYTES = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10);
const WEBP_BYTES = textEncoder.encode("RIFF\x1a\x00\x00\x00WEBPVP8X");

function makeHarness() {
	const entries = new Map<string, TAbstractFile>();
	const frontmatterByPath = new Map<string, Record<string, unknown>>();

	const addFolder = (path: string): TFolder => {
		const norm = normalizePath(path);
		const existing = entries.get(norm);
		if (existing instanceof TFolder) return existing;
		const folder = Object.assign(new TFolder(), { path: norm, name: norm.slice(norm.lastIndexOf("/") + 1), children: [] as TAbstractFile[] });
		entries.set(norm, folder);
		return folder;
	};

	const addFile = (path: string): TFile => {
		const norm = normalizePath(path);
		const name = norm.slice(norm.lastIndexOf("/") + 1);
		const dot = name.lastIndexOf(".");
		const file = Object.assign(new TFile(), {
			path: norm, name,
			basename: dot >= 0 ? name.slice(0, dot) : name,
			extension: dot >= 0 ? name.slice(dot + 1) : "",
		});
		entries.set(norm, file);
		const slash = norm.lastIndexOf("/");
		if (slash > 0) {
			const parent = entries.get(norm.slice(0, slash));
			if (parent instanceof TFolder) parent.children.push(file);
		}
		return file;
	};

	const addNote = (path: string, fm: Record<string, unknown>): TFile => {
		const file = addFile(path);
		frontmatterByPath.set(file.path, { ...fm });
		return file;
	};

	const createFolder = vi.fn(async (path: string) => {
		const norm = normalizePath(path);
		if (entries.has(norm)) throw new Error("Folder already exists");
		return addFolder(norm);
	});

	const createBinary = vi.fn(async (path: string, _data: ArrayBuffer) => {
		const norm = normalizePath(path);
		const slash = norm.lastIndexOf("/");
		if (slash > 0 && !(entries.get(norm.slice(0, slash)) instanceof TFolder)) throw new Error(`Parent missing: ${norm}`);
		if (entries.has(norm)) throw new Error(`File exists: ${norm}`);
		return addFile(norm);
	});

	const processFrontMatter = vi.fn(async (file: TFile, fn: (fm: Record<string, unknown>) => void) => {
		const fm = frontmatterByPath.get(file.path) ?? {};
		fn(fm);
		frontmatterByPath.set(file.path, fm);
	});

	const app: PortraitCacheApp = {
		vault: {
			getAbstractFileByPath: (path: string) => entries.get(normalizePath(path)) ?? null,
			getResourcePath: (file: TFile) => `app://local/${file.path}`,
			createFolder,
			createBinary,
		},
		metadataCache: {
			getFileCache: ((file: TFile) => ({ frontmatter: frontmatterByPath.get(file.path) })) as never,
			fileToLinktext: (file: TFile) =>
				[...entries.values()].filter((e) => e instanceof TFile && e.name === file.name).length === 1 ? file.name : file.path,
		},
		fileManager: { processFrontMatter },
	};

	return { app, entries, frontmatterByPath, addNote, addFile, addFolder, createFolder, createBinary, processFrontMatter };
}

const defaultBitmapDecoder = (width = 256, height = 256): PortraitCacheOptions => ({
	decodeImage: vi.fn(async (): Promise<ImageBitmapLike> => ({ width, height, close: vi.fn() })),
});

beforeEach(() => { mockedRequestUrl.mockReset(); });

describe("resolveImage remote detection", () => {
	it("never marks an Android _capacitor_file_ vault resource URL as remote", () => {
		const note = Object.assign(new TFile(), { path: "People/Merlin.md", basename: "Merlin" });
		const portrait = Object.assign(new TFile(), { path: "Assets/merlin.png", basename: "merlin" });
		const androidUrl = "http://localhost/_capacitor_file_/storage/emulated/0/Vault/Assets/merlin.png";
		const fakeApp = {
			vault: {
				getResourcePath: () => androidUrl,
				getAbstractFileByPath: (p: string) => (p === portrait.path ? portrait : null),
			},
			metadataCache: { getFirstLinkpathDest: () => portrait },
		} as unknown as App;
		const settings = makeSettings();
		const resolve = (npcimage: string) =>
			resolveImage(fakeApp, note, settings, { frontmatter: { npcimage } } as unknown as CachedMetadata);

		expect(resolve("[[merlin.png]]")).toEqual({ url: androidUrl, isRemote: false });
		expect(resolve("https://example.com/merlin.png")).toEqual({ url: "https://example.com/merlin.png", isRemote: true });
		expect(resolve("data:image/png;base64,AAAA")).toEqual({ url: "data:image/png;base64,AAAA", isRemote: false });
		expect(resolve("data:text/html,<script>alert(1)</script>")).toBeNull();
	});
});

describe("path and filename helpers", () => {
	it("removes forbidden filename characters, trims dots/spaces, and falls back to portrait", () => {
		expect(sanitizePortraitBasename('Dr: "Merlin" / *?|<>#^[1]')).toBe("Dr Merlin  1");
		expect(sanitizePortraitBasename("...   Alice . .  ")).toBe("Alice");
		expect(sanitizePortraitBasename("a".repeat(58) + "...   ")).toBe("a".repeat(58));
		expect(sanitizePortraitBasename("...:/*?")).toBe("portrait");
		expect(sanitizePortraitBasename("")).toBe("portrait");
	});

	it("truncates by grapheme cluster and UTF-8 byte budget without splitting emoji ZWJ sequences", () => {
		const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
		const out = sanitizePortraitBasename(family.repeat(20));
		const byteLen = textEncoder.encode(out).length;
		expect(byteLen).toBeLessThanOrEqual(180);
		expect(byteLen % 25).toBe(0);
		expect(out).toBe(family.repeat(7));
	});

	it("normalizes portrait folders and rejects traversal and wikilink delimiters", () => {
		expect(normalizePortraitFolder("  Assets\\Portraits/  ")).toBe("Assets/Portraits");
		for (const bad of ["   ", ".", "./Portraits", "Assets/./Portraits", "Assets/.", "../outside", "Assets/../outside", "Portraits [2026]", "Portraits#1", "Portraits|alt"]) {
			expect(normalizePortraitFolder(bad), bad).toBe("Relations Portraits");
		}
	});
});

describe("detectPortraitType", () => {
	it("detects standard raster formats, AVIF brands, and SVG while rejecting HTML", () => {
		expect(detectPortraitType(toBuf(PNG_BYTES))).toBe("png");
		expect(detectPortraitType(toBuf(JPEG_BYTES))).toBe("jpg");
		expect(detectPortraitType(toBuf(GIF_BYTES))).toBe("gif");
		expect(detectPortraitType(toBuf(WEBP_BYTES))).toBe("webp");
		expect(detectPortraitType(enc("<html><body>not an image</body></html>"))).toBeNull();
		expect(detectPortraitType(enc('<?xml version="1.0"?><!DOCTYPE svg><SVG xmlns="http://www.w3.org/2000/svg"></SVG>'))).toBe("svg");

		const avifDirect = new Uint8Array(16);
		new DataView(avifDirect.buffer).setUint32(0, 16);
		avifDirect.set(textEncoder.encode("ftypavif"), 4);
		expect(detectPortraitType(toBuf(avifDirect))).toBe("avif");

		const avifCompat = new Uint8Array(24);
		new DataView(avifCompat.buffer).setUint32(0, 24);
		avifCompat.set(textEncoder.encode("ftypmif1"), 4);
		avifCompat.set(textEncoder.encode("avif"), 20);
		expect(detectPortraitType(toBuf(avifCompat))).toBe("avif");
	});

	it("scans pathological SVG prologues in linear time without backtracking", () => {
		const start = performance.now();
		expect(detectPortraitType(enc("<?" + "?><?".repeat(400)))).toBeNull();
		expect(detectPortraitType(enc("<!DOCTYPE svg " + "[]".repeat(200)))).toBeNull();
		expect(detectPortraitType(enc("<!--".repeat(400)))).toBeNull();
		expect(performance.now() - start).toBeLessThan(100);
	});
});

describe("savesPortraitFor and renderNodePortraits", () => {
	it("saves only the focused note by default and every note when opted in", () => {
		expect(savesPortraitFor({ saveRemotePortraits: false, saveAllGraphPortraits: true }, "A.md", "A.md")).toBe(false);
		expect(savesPortraitFor({ saveRemotePortraits: true, saveAllGraphPortraits: false }, "A.md", "A.md")).toBe(true);
		expect(savesPortraitFor({ saveRemotePortraits: true, saveAllGraphPortraits: false }, "B.md", "A.md")).toBe(false);
		expect(savesPortraitFor({ saveRemotePortraits: true, saveAllGraphPortraits: false }, "A.md", undefined)).toBe(false);
		expect(savesPortraitFor({ saveRemotePortraits: true, saveAllGraphPortraits: true }, "B.md", "A.md")).toBe(true);
		expect(savesPortraitFor({ saveRemotePortraits: true, saveAllGraphPortraits: true }, "B.md", undefined)).toBe(true);
	});

	it("keeps showing the original URL when saving is blocked or fails", async () => {
		const blockedUrl = "http://127.0.0.1/secret.png", failedUrl = "https://example.com/offline.png";
		const portraitCache = {
			peekSavedResource: () => null,
			resolvePortraitOutcome: vi.fn(async (_n: string, url: string) =>
				url === blockedUrl ? { status: "blocked" as const } : { status: "fallback" as const }),
		} as unknown as PortraitCache;
		await withCy([
			{ data: { id: "Blocked.md", image: blockedUrl, imageIsRemote: true, hasImage: "true" } },
			{ data: { id: "Failed.md", image: failedUrl, imageIsRemote: true, hasImage: "true" } },
		], async (cy) => {
			await renderNodePortraits(cy.nodes(), { portraitCache, settings: makeSettings({ saveAllGraphPortraits: true }), highlightId: "Blocked.md" });
			expect(cy.getElementById("Blocked.md").data("hasImage")).toBe("true");
			expect(cy.getElementById("Blocked.md").style("background-image")).toBe(blockedUrl);
			expect(cy.getElementById("Failed.md").data("hasImage")).toBe("true");
			expect(cy.getElementById("Failed.md").style("background-image")).toBe(failedUrl);
		});
	});

	it("shares the focused save with a display-only node even when the display-only node comes first", async () => {
		const url = "https://example.com/shared.png";
		const savedUrl = "app://local/Relations Portraits/Focused-1234567890ab.png";
		const resolvePortraitOutcome = vi.fn(async (_n: string, _u: string, opts?: { save?: boolean }) =>
			opts?.save === false ? { status: "fallback" as const } : { status: "saved" as const, resourceUrl: savedUrl });
		const portraitCache = { peekSavedResource: () => null, resolvePortraitOutcome } as unknown as PortraitCache;
		await withCy([
			{ data: { id: "Other.md", image: url, imageIsRemote: true, hasImage: "true" } },
			{ data: { id: "Focused.md", image: url, imageIsRemote: true, hasImage: "true" } },
		], async (cy) => {
			await renderNodePortraits(cy.nodes(), { portraitCache, settings: makeSettings(), highlightId: "Focused.md" });
			expect(resolvePortraitOutcome).toHaveBeenCalledTimes(1);
			expect(resolvePortraitOutcome).toHaveBeenCalledWith("Focused.md", url);
			expect(cy.getElementById("Other.md").style("background-image")).toBe(savedUrl);
			expect(cy.getElementById("Focused.md").style("background-image")).toBe(savedUrl);
		});
	});

	it("still displays a URL whose download was blocked, without downloading it again", async () => {
		const url = "https://example.com/bomb.svg", settings = makeSettings(), h = makeHarness();
		h.addNote("Focused.md", { npcimage: url });
		mockedRequestUrl.mockResolvedValue(ok(enc('<!DOCTYPE svg [<!ENTITY a "b">]><svg>&a;</svg>')));
		const cache = new PortraitCache(h.app, () => settings, defaultBitmapDecoder());
		expect(await cache.resolvePortraitOutcome("Focused.md", url)).toEqual({ status: "blocked" });
		await withCy([{ data: { id: "Other.md", image: url, imageIsRemote: true, hasImage: "true" } }], async (cy) => {
			const render = renderNodePortraits(cy.nodes(), { portraitCache: cache, settings, highlightId: "Focused.md" });
			expect(cy.getElementById("Other.md").style("background-image")).toBe(url);
			await render;
			expect(cy.getElementById("Other.md").data("hasImage")).toBe("true");
			expect(cy.getElementById("Other.md").style("background-image")).toBe(url);
		});
		expect(mockedRequestUrl).toHaveBeenCalledTimes(1);
	});

	it("shows an already-saved copy immediately, before the focused note's rewrite finishes", async () => {
		const url = "https://example.com/shared.png", settings = makeSettings(), h = makeHarness();
		h.addNote("Other.md", { npcimage: url });
		h.addNote("Focused.md", { npcimage: url });
		mockedRequestUrl.mockResolvedValue(ok(toBuf(PNG_BYTES)));
		const cache = new PortraitCache(h.app, () => settings, defaultBitmapDecoder());
		const savedUrl = await resolvePortrait(cache, "Other.md", url);

		const release = deferred();
		h.processFrontMatter.mockImplementation(async (file: TFile, fn: (fm: Record<string, unknown>) => void) => {
			await release.promise;
			const fm = h.frontmatterByPath.get(file.path) ?? {};
			fn(fm);
			h.frontmatterByPath.set(file.path, fm);
		});
		await withCy([{ data: { id: "Focused.md", image: url, imageIsRemote: true, hasImage: "true" } }], async (cy) => {
			const render = renderNodePortraits(cy.nodes(), { portraitCache: cache, settings, highlightId: "Focused.md" });
			expect(cy.getElementById("Focused.md").style("background-image")).toBe(savedUrl);
			release.resolve();
			await render;
			expect(cy.getElementById("Focused.md").style("background-image")).toBe(savedUrl);
		});
	});
});

describe("PortraitCache", () => {
	it("does not download or rewrite when saveRemotePortraits is off", async () => {
		const h = makeHarness();
		h.addNote("People/Merlin.md", { npcimage: "https://example.com/merlin.png" });
		const cache = new PortraitCache(h.app, () => makeSettings({ saveRemotePortraits: false }), defaultBitmapDecoder());
		expect(await resolvePortrait(cache, "People/Merlin.md", "https://example.com/merlin.png")).toBeNull();
		expect(mockedRequestUrl).not.toHaveBeenCalled();
		expect(h.createBinary).not.toHaveBeenCalled();
		expect(h.processFrontMatter).not.toHaveBeenCalled();
	});

	it("survives concurrent first saves with a slow async createFolder and recovers from a racing writer", async () => {
		const h = makeHarness();
		h.addNote("People/A.md", { npcimage: "https://example.com/a.png" });
		h.addNote("People/B.md", { npcimage: "https://example.com/b.png" });
		mockedRequestUrl.mockResolvedValue(ok(toBuf(PNG_BYTES)));
		h.createFolder.mockImplementation(async (path: string) => {
			await new Promise((r) => setTimeout(r, 15));
			const norm = normalizePath(path);
			if (h.entries.has(norm)) throw new Error("Folder already exists");
			return h.addFolder(norm);
		});

		const cache = new PortraitCache(h.app, () => makeSettings({ portraitFolder: "Assets/Portraits" }), defaultBitmapDecoder());
		const [resA, resB] = await Promise.all([
			resolvePortrait(cache, "People/A.md", "https://example.com/a.png"),
			resolvePortrait(cache, "People/B.md", "https://example.com/b.png"),
		]);
		expect(resA).toMatch(/^app:\/\/local\/Assets\/Portraits\/A-[a-f0-9]{12}\.png$/);
		expect(resB).toMatch(/^app:\/\/local\/Assets\/Portraits\/B-[a-f0-9]{12}\.png$/);
		expect(h.createFolder).toHaveBeenCalledTimes(2);

		// Recovery when another writer creates the folder a tick after createFolder rejects.
		const h2 = makeHarness();
		h2.addNote("People/C.md", { npcimage: "https://example.com/c.png" });
		h2.createFolder.mockImplementationOnce(async (path: string) => {
			setTimeout(() => { h2.addFolder(path); }, 0);
			throw new Error("Folder already exists");
		});
		const cache2 = new PortraitCache(h2.app, () => makeSettings(), defaultBitmapDecoder());
		expect(await resolvePortrait(cache2, "People/C.md", "https://example.com/c.png"))
			.toMatch(/^app:\/\/local\/Relations Portraits\/C-[a-f0-9]{12}\.png$/);
	});

	it("enforces max concurrent downloads and queues the rest", async () => {
		const h = makeHarness();
		const urls = [1, 2, 3, 4, 5].map((i) => `https://example.com/p${i}.png`);
		urls.forEach((u, i) => h.addNote(`People/N${i}.md`, { npcimage: u }));

		let active = 0, peak = 0;
		mockedRequestUrl.mockImplementation(() => asReq((async () => {
			peak = Math.max(peak, ++active);
			await new Promise((r) => setTimeout(r, 20));
			active--;
			return ok(toBuf(PNG_BYTES));
		})()));

		const cache = new PortraitCache(h.app, () => makeSettings(), { ...defaultBitmapDecoder(), maxConcurrentDownloads: 2 });
		const results = await Promise.all(urls.map((u, i) => resolvePortrait(cache, `People/N${i}.md`, u)));
		expect(peak).toBe(2);
		expect(results.every((r) => r !== null)).toBe(true);
	});

	it("refuses oversized response bodies without saving", async () => {
		const h = makeHarness();
		h.addNote("People/BodyBig.md", { npcimage: "https://example.com/body-big.png" });
		mockedRequestUrl.mockResolvedValue(ok(new ArrayBuffer(2 * 1024 * 1024)));
		const cache = new PortraitCache(h.app, () => makeSettings(), { ...defaultBitmapDecoder(), maxDownloadBytes: 1024 * 1024 });
		expect(await resolvePortrait(cache, "People/BodyBig.md", "https://example.com/body-big.png")).toBeNull();
		expect(mockedRequestUrl).toHaveBeenCalledTimes(1);
		expect(h.createBinary).not.toHaveBeenCalled();
	});

	it("rejects unreadable rasters, blocks oversized decoded bitmaps, and blocks SVGs with <!ENTITY>", async () => {
		const h = makeHarness();
		h.addNote("People/Bad.md", { npcimage: "https://example.com/bad.png" });
		h.addNote("People/Huge.md", { npcimage: "https://example.com/huge.png" });
		h.addNote("People/ShortSvg.md", { npcimage: "https://example.com/short.svg" });
		h.addNote("People/LongSvg.md", { npcimage: "https://example.com/long.svg" });

		mockedRequestUrl.mockResolvedValue(ok(toBuf(PNG_BYTES)));
		const failCache = new PortraitCache(h.app, () => makeSettings(), {
			decodeImage: vi.fn(async () => { throw new Error("Decode failed"); }),
		});
		expect(await failCache.resolvePortraitOutcome("People/Bad.md", "https://example.com/bad.png")).toEqual({ status: "fallback" });

		const hugeCache = new PortraitCache(h.app, () => makeSettings(), defaultBitmapDecoder(20_000, 20_000));
		expect(await hugeCache.resolvePortraitOutcome("People/Huge.md", "https://example.com/huge.png")).toEqual({ status: "blocked" });

		const rasterizeSvg = vi.fn();
		const svgCache = new PortraitCache(h.app, () => makeSettings(), { ...defaultBitmapDecoder(), rasterizeSvg });
		mockedRequestUrl.mockResolvedValue(ok(enc('<!DOCTYPE svg [<!ENTITY a "b">]><svg>&a;</svg>')));
		expect(await svgCache.resolvePortraitOutcome("People/ShortSvg.md", "https://example.com/short.svg")).toEqual({ status: "blocked" });
		mockedRequestUrl.mockResolvedValue(ok(enc(`<!-- ${"x".repeat(5000)} --><!DOCTYPE svg [<!ENTITY a "b">]><svg>&a;</svg>`)));
		expect(await svgCache.resolvePortraitOutcome("People/LongSvg.md", "https://example.com/long.svg")).toEqual({ status: "blocked" });
		expect(rasterizeSvg).not.toHaveBeenCalled();
		expect(h.createBinary).not.toHaveBeenCalled();
	});

	it("downscales oversized rasters preferring WebP with PNG fallback, keeps small images untouched, and rasterizes SVGs", async () => {
		const h = makeHarness();
		h.addNote("People/Tall.md", { npcimage: "https://example.com/tall.jpg" });
		h.addNote("People/Wide.md", { npcimage: "https://example.com/wide.png" });
		h.addNote("People/Small.md", { npcimage: "https://example.com/small.gif" });
		h.addNote("People/Vector.md", { npcimage: "https://example.com/vector.svg" });

		const drawnSizes: Array<{ w: number; h: number }> = [];
		let webpSupported = true;
		const createCanvas = (): CanvasLike => ({
			width: 0, height: 0,
			getContext: () => ({ drawImage: (_img, _dx, _dy, dw, dh) => drawnSizes.push({ w: dw, h: dh }) }),
			toBlob: (cb, type) => {
				if (type === "image/webp" && webpSupported) cb(new Blob([WEBP_BYTES], { type: "image/webp" }));
				else if (type === "image/png") cb(new Blob([PNG_BYTES], { type: "image/png" }));
				else cb(null);
			},
		});

		const cache = new PortraitCache(h.app, () => makeSettings({ portraitMaxDimensionPx: 512 }), {
			decodeImage: vi.fn(async (blob) => ({
				width: blob.type === "image/gif" ? 128 : blob.type === "image/jpeg" ? 400 : 1024,
				height: blob.type === "image/gif" ? 128 : blob.type === "image/jpeg" ? 1000 : 512,
				close: vi.fn(),
			})),
			createCanvas,
			rasterizeSvg: vi.fn(async () => ({ data: toBuf(WEBP_BYTES), ext: "webp" })),
		});

		mockedRequestUrl.mockResolvedValue(ok(toBuf(JPEG_BYTES)));
		expect(await resolvePortrait(cache, "People/Tall.md", "https://example.com/tall.jpg")).toMatch(/\.webp$/);
		expect(drawnSizes[0]).toEqual({ w: 205, h: 512 });

		webpSupported = false;
		mockedRequestUrl.mockResolvedValue(ok(toBuf(PNG_BYTES)));
		expect(await resolvePortrait(cache, "People/Wide.md", "https://example.com/wide.png")).toMatch(/\.png$/);
		expect(drawnSizes[1]).toEqual({ w: 512, h: 256 });

		mockedRequestUrl.mockResolvedValue(ok(toBuf(GIF_BYTES)));
		expect(await resolvePortrait(cache, "People/Small.md", "https://example.com/small.gif")).toMatch(/\.gif$/);
		expect(drawnSizes).toHaveLength(2);

		mockedRequestUrl.mockResolvedValue(ok(enc('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"></svg>')));
		expect(await resolvePortrait(cache, "People/Vector.md", "https://example.com/vector.svg")).toMatch(/\.webp$/);
	});

	it("guards frontmatter rewrite when portrait value or configured property changes mid-download", async () => {
		const h = makeHarness(), url = "https://example.com/portrait.png", settings = makeSettings();
		const note = h.addNote("People/Merlin.md", { npcimage: url, alternate: url });
		const started = deferred(), downloaded = deferred<ReturnType<typeof ok>>();
		mockedRequestUrl.mockImplementation(() => asReq((started.resolve(), downloaded.promise)));

		const cache = new PortraitCache(h.app, () => settings, defaultBitmapDecoder());
		const pending = cache.resolvePortraitOutcome(note.path, url);
		await started.promise;
		h.frontmatterByPath.set(note.path, { npcimage: "[[custom.png]]", alternate: url });
		settings.imageProperty = "alternate";
		downloaded.resolve(ok(toBuf(PNG_BYTES)));
		await pending;

		expect(h.frontmatterByPath.get(note.path)).toEqual({ npcimage: "[[custom.png]]", alternate: url });
		expect(h.processFrontMatter).not.toHaveBeenCalled();
	});

	it.each([false, true])("keeps the rewrite tied to the original note when its path is reused (moved: %s)", async (moved) => {
		const h = makeHarness(), url = "https://example.com/reused.png";
		const path = "Original.md", movedPath = "Moved.md";
		const note = h.addNote(path, { npcimage: url });
		const started = deferred(), downloaded = deferred<ReturnType<typeof ok>>();
		mockedRequestUrl.mockImplementation(() => asReq((started.resolve(), downloaded.promise)));
		const cache = new PortraitCache(h.app, () => makeSettings(), defaultBitmapDecoder());

		const pending = resolvePortrait(cache, path, url);
		await started.promise;
		h.entries.delete(path);
		if (moved) {
			note.path = movedPath;
			h.entries.set(movedPath, note);
			h.frontmatterByPath.set(movedPath, { npcimage: url });
		}
		h.addNote(path, { npcimage: url });
		downloaded.resolve(ok(toBuf(PNG_BYTES)));
		await pending;

		expect(h.frontmatterByPath.get(path)).toEqual({ npcimage: url });
		if (moved) expect(h.frontmatterByPath.get(movedPath)?.npcimage).toMatch(/^\[\[Original-/);
		else expect(h.processFrontMatter).not.toHaveBeenCalled();
	});

	it("serializes concurrent rewrites for different URLs on the same note", async () => {
		const h = makeHarness(), urlA = "https://example.com/a.png", urlB = "https://example.com/b.png";
		h.addNote("People/Merlin.md", { npcimage: urlB });
		h.addFolder("Relations Portraits");
		const fileA = h.addFile("Relations Portraits/Merlin-111111111111.png");
		const fileB = h.addFile("Relations Portraits/Merlin-222222222222.png");

		const onA = deferred(), releaseA = deferred();
		let call = 0;
		h.processFrontMatter.mockImplementation(async (file: TFile, fn: (fm: Record<string, unknown>) => void) => {
			if (call++ === 0) { onA.resolve(); await releaseA.promise; }
			const fm = h.frontmatterByPath.get(file.path) ?? {};
			fn(fm);
			h.frontmatterByPath.set(file.path, fm);
		});

		const cache = new PortraitCache(h.app, () => makeSettings(), defaultBitmapDecoder());
		const rwA = cache.rewriteNoteFrontmatter("People/Merlin.md", urlA, fileA);
		await onA.promise;
		const rwB = cache.rewriteNoteFrontmatter("People/Merlin.md", urlB, fileB);
		releaseA.resolve();
		await Promise.all([rwA, rwB]);
		expect(h.frontmatterByPath.get("People/Merlin.md")).toEqual({ npcimage: "[[Merlin-222222222222.png]]", "npcimage-source": urlB });
	});

	it("preserves user <prop>-source values and replaces only earlier portrait URLs that have a saved copy", async () => {
		const h = makeHarness(), url = "https://example.com/merlin.png", replacement = "https://example.com/replacement.png";
		const initial = "https://example.com/initial.png", credit = "https://artist.example/commission";
		h.addNote("People/Merlin.md", { npcimage: url, "npcimage-source": "Commission by Artist X" });
		h.addNote("People/Arthur.md", { npcimage: replacement, "npcimage-source": `${initial}#old` });
		h.addNote("People/Gwen.md", { npcimage: "https://example.com/gwen.png", "npcimage-source": credit });
		h.addNote("People/Blank.md", { npcimage: "https://example.com/blank.png", "npcimage-source": "   " });
		h.addFolder("Relations Portraits");
		h.addFile(`Relations Portraits/Arthur-${await urlHash(initial)}.png`);
		mockedRequestUrl.mockResolvedValue(ok(toBuf(PNG_BYTES)));

		const cache = new PortraitCache(h.app, () => makeSettings(), defaultBitmapDecoder());
		await resolvePortrait(cache, "People/Merlin.md", url);
		await resolvePortrait(cache, "People/Arthur.md", replacement);
		await resolvePortrait(cache, "People/Gwen.md", "https://example.com/gwen.png");
		await resolvePortrait(cache, "People/Blank.md", "https://example.com/blank.png");
		expect(h.frontmatterByPath.get("People/Merlin.md")?.["npcimage-source"]).toBe("Commission by Artist X");
		expect(h.frontmatterByPath.get("People/Arthur.md")?.["npcimage-source"]).toBe(replacement);
		expect(h.frontmatterByPath.get("People/Gwen.md")?.["npcimage-source"]).toBe(credit);
		expect(h.frontmatterByPath.get("People/Gwen.md")?.npcimage).toMatch(/^\[\[Gwen-[0-9a-f]{12}\.png\]\]$/);
		expect(h.frontmatterByPath.get("People/Blank.md")?.["npcimage-source"]).toBe("https://example.com/blank.png");
	});

	it("reuses one saved portrait across notes and across restarts by URL hash", async () => {
		const h = makeHarness(), url = "https://example.com/shared.png", urlWithFragment = `${url}#crop=1`, settings = makeSettings();
		h.addNote("People/Alice.md", { npcimage: url });
		h.addNote("People/Bob.md", { npcimage: urlWithFragment });
		h.addNote("People/Carol.md", { npcimage: url });

		let getCount = 0;
		mockedRequestUrl.mockImplementation(() => asReq(Promise.resolve((getCount++, ok(toBuf(PNG_BYTES))))));
		const cache = new PortraitCache(h.app, () => settings, defaultBitmapDecoder());
		const [resA, resB] = await Promise.all([
			resolvePortrait(cache, "People/Alice.md", url),
			resolvePortrait(cache, "People/Bob.md", urlWithFragment),
		]);
		expect(resA).toBe(resB);
		expect(getCount).toBe(1);
		expect(h.createBinary).toHaveBeenCalledTimes(1);

		const savedPath = [...h.entries.keys()].find((p) => p.endsWith(".png"))!;
		const savedName = savedPath.slice(savedPath.lastIndexOf("/") + 1);
		expect(h.frontmatterByPath.get("People/Alice.md")).toEqual({ npcimage: `[[${savedName}]]`, "npcimage-source": url });
		expect(h.frontmatterByPath.get("People/Bob.md")).toEqual({ npcimage: `[[${savedName}]]`, "npcimage-source": urlWithFragment });

		// Simulate restart while offline: fresh PortraitCache finds the file in portraitFolder by URL hash.
		mockedRequestUrl.mockRejectedValue(new Error("Offline"));
		const restarted = new PortraitCache(h.app, () => settings, defaultBitmapDecoder());
		expect(await restarted.resolvePortraitOutcome("People/Carol.md", url, { save: false })).toEqual({ status: "saved", resourceUrl: resA });
		expect(h.frontmatterByPath.get("People/Carol.md")).toEqual({ npcimage: url });
		expect(await resolvePortrait(restarted, "People/Carol.md", url)).toBe(resA);
		expect(h.frontmatterByPath.get("People/Carol.md")).toEqual({ npcimage: `[[${savedName}]]`, "npcimage-source": url });
		expect(getCount).toBe(1);
	});

	it("rediscovers a collision-suffixed saved portrait after restart", async () => {
		const h = makeHarness(), url = "https://example.com/collision.png", settings = makeSettings();
		const note = h.addNote("Merlin.md", { npcimage: url });
		const base = `${settings.portraitFolder}/Merlin-${await urlHash(url)}`;
		h.addFolder(settings.portraitFolder);
		h.addFolder(`${base}.png`);
		mockedRequestUrl.mockResolvedValue(ok(toBuf(PNG_BYTES)));

		const cache = new PortraitCache(h.app, () => settings, defaultBitmapDecoder());
		const saved = await resolvePortrait(cache, note.path, url);
		expect(saved).toBe(`app://local/${base}-2.png`);

		const restarted = new PortraitCache(h.app, () => settings, defaultBitmapDecoder());
		expect(await restarted.resolvePortraitOutcome(note.path, url, { save: false }))
			.toEqual({ status: "saved", resourceUrl: saved });
		expect(mockedRequestUrl).toHaveBeenCalledTimes(1);
	});

	it("updates cached paths on rename and clears them on delete", async () => {
		const h = makeHarness(), url = "https://example.com/merlin.png";
		h.addNote("People/Merlin.md", { npcimage: url });
		mockedRequestUrl.mockResolvedValue(ok(toBuf(PNG_BYTES)));
		const cache = new PortraitCache(h.app, () => makeSettings(), defaultBitmapDecoder());
		await resolvePortrait(cache, "People/Merlin.md", url);

		const oldPath = [...h.entries.keys()].find((p) => p.endsWith(".png"))!;
		const file = h.entries.get(oldPath) as TFile;
		h.entries.delete(oldPath);
		file.path = "Relations Portraits/Merlin-custom.png";
		file.name = "Merlin-custom.png";
		h.entries.set(file.path, file);

		cache.handleRename(file, oldPath);
		expect(await cache.resolvePortraitOutcome("People/Merlin.md", url, { save: false }))
			.toEqual({ status: "saved", resourceUrl: `app://local/${file.path}` });

		h.entries.delete(file.path);
		const dir = h.entries.get("Relations Portraits") as TFolder;
		dir.children = dir.children.filter((c) => c !== file);
		cache.handleDelete(file);
		expect(await cache.resolvePortraitOutcome("People/Merlin.md", url, { save: false })).toEqual({ status: "fallback" });
	});

	it("stops queued writes on dispose", async () => {
		const h = makeHarness();
		h.addNote("People/A.md", { npcimage: "https://example.com/a.png" });
		h.addNote("People/B.md", { npcimage: "https://example.com/b.png" });

		const onA = deferred(), releaseA = deferred();
		mockedRequestUrl.mockImplementation((req) => asReq((async () => {
			if (typeof req === "object" && req.url.endsWith("a.png")) { onA.resolve(); await releaseA.promise; }
			return ok(toBuf(PNG_BYTES));
		})()));

		const cache = new PortraitCache(h.app, () => makeSettings(), { ...defaultBitmapDecoder(), maxConcurrentDownloads: 1 });
		const pA = resolvePortrait(cache, "People/A.md", "https://example.com/a.png");
		const pB = resolvePortrait(cache, "People/B.md", "https://example.com/b.png");
		await onA.promise;
		cache.dispose();
		releaseA.resolve();
		expect(await pA).toBeNull();
		expect(await pB).toBeNull();
		expect(h.createBinary).not.toHaveBeenCalled();
		expect(h.processFrontMatter).not.toHaveBeenCalled();
	});

	it("aborts an in-flight hung request on dispose without waiting for requestTimeoutMs", async () => {
		const h = makeHarness();
		h.addNote("People/Hung.md", { npcimage: "https://example.com/hung.png" });
		const started = deferred();
		mockedRequestUrl.mockImplementation(() => {
			started.resolve();
			return asReq(new Promise(() => {}));
		});
		const cache = new PortraitCache(h.app, () => makeSettings(), { ...defaultBitmapDecoder(), requestTimeoutMs: 60_000 });
		const pending = resolvePortrait(cache, "People/Hung.md", "https://example.com/hung.png");
		await started.promise;
		cache.dispose();
		expect(await pending).toBeNull();
	});

	it("refuses permanent 4xx errors without retrying and advances exponential backoff on 5xx", async () => {
		const h = makeHarness();
		h.addNote("People/Missing.md", { npcimage: "https://cdn.example.com/404.png" });
		h.addNote("People/Flaky.md", { npcimage: "https://cdn.example.com/503.png" });

		let get404Count = 0;
		mockedRequestUrl.mockImplementation((req) => asReq(Promise.resolve(
			typeof req === "object" && req.url.includes("404.png")
				? (get404Count++, ok(new ArrayBuffer(0), 404))
				: ok(new ArrayBuffer(0), 503),
		)));

		let now = 1_000_000;
		const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
		try {
			const cache = new PortraitCache(h.app, () => makeSettings(), defaultBitmapDecoder());
			expect(await resolvePortrait(cache, "People/Missing.md", "https://cdn.example.com/404.png")).toBeNull();
			expect(await resolvePortrait(cache, "People/Missing.md", "https://cdn.example.com/404.png")).toBeNull();
			expect(get404Count).toBe(1);

			expect(await resolvePortrait(cache, "People/Flaky.md", "https://cdn.example.com/503.png")).toBeNull();
			now += 31_000;
			expect(await resolvePortrait(cache, "People/Flaky.md", "https://cdn.example.com/503.png")).toBeNull();
			const callsAfterSecond = mockedRequestUrl.mock.calls.length;
			now += 45_000;
			expect(await resolvePortrait(cache, "People/Flaky.md", "https://cdn.example.com/503.png")).toBeNull();
			expect(mockedRequestUrl.mock.calls.length).toBe(callsAfterSecond);
		} finally { nowSpy.mockRestore(); }
	});

	it("holds slots for timed-out requests until settled or stale while queued downloads wait cleanly", async () => {
		const h = makeHarness(), stalledUrl = "https://example.com/stalled.png", fastUrl = "https://example.com/fast.png";
		h.addNote("People/Stalled.md", { npcimage: stalledUrl });
		h.addNote("People/Fast.md", { npcimage: fastUrl });

		const stalled = deferred<ReturnType<typeof ok>>(), response = ok(toBuf(PNG_BYTES));
		mockedRequestUrl.mockImplementation((req) => asReq(
			(typeof req === "string" ? req : req.url) === stalledUrl ? stalled.promise : Promise.resolve(response),
		));

		const cache = new PortraitCache(h.app, () => makeSettings(), { ...defaultBitmapDecoder(), requestTimeoutMs: 20, maxConcurrentDownloads: 1 });
		const stalledP = resolvePortrait(cache, "People/Stalled.md", stalledUrl);
		const fastP = resolvePortrait(cache, "People/Fast.md", fastUrl);
		const fastSettled = vi.fn();
		void fastP.then(fastSettled);

		expect(await stalledP).toBeNull();
		await new Promise((r) => setTimeout(r, 10));
		expect(fastSettled).not.toHaveBeenCalled();
		stalled.resolve(response);
		expect(await fastP).toMatch(/\/Fast-[a-f0-9]{12}\.png$/);
		cache.dispose();

		// Never-settling request releases its slot after the stale window so queued downloads proceed.
		const h2 = makeHarness();
		h2.addNote("People/Hung.md", { npcimage: "https://example.com/hung.png" });
		h2.addNote("People/Next.md", { npcimage: "https://example.com/next.png" });
		mockedRequestUrl.mockReset();
		mockedRequestUrl.mockImplementation((req) => asReq(
			(typeof req === "string" ? req : req.url).includes("hung") ? new Promise(() => {}) : Promise.resolve(ok(toBuf(PNG_BYTES))),
		));
		const cache2 = new PortraitCache(h2.app, () => makeSettings(), {
			...defaultBitmapDecoder(), requestTimeoutMs: 20, staleRequestMs: 30, maxConcurrentDownloads: 1,
		});
		expect(await resolvePortrait(cache2, "People/Hung.md", "https://example.com/hung.png")).toBeNull();
		expect(await resolvePortrait(cache2, "People/Next.md", "https://example.com/next.png")).toMatch(/\/Next-[a-f0-9]{12}\.png$/);
		cache2.dispose();
	});

	it("blocks local/private URLs, validates bounds, prefers raster Accept, and rasterizes percent-sized SVGs via viewBox", async () => {
		for (const u of [
			"http://localhost/pic.png", "http://sub.localhost/pic.png", "http://127.0.0.1/pic.png", "http://0x7f000001/pic.png",
			"http://10.0.0.1/pic.png", "http://172.16.5.4/pic.png", "http://192.168.1.10/pic.png", "http://169.254.169.254/latest/meta-data/",
			"http://100.64.0.1/pic.png", "http://[::1]/pic.png", "http://[::ffff:127.0.0.1]/pic.png", "http://[::127.0.0.1]/pic.png",
			"http://[::10.0.0.1]/pic.png", "http://[64:ff9b::127.0.0.1]/pic.png", "http://[64:ff9b:1::10.0.0.1]/pic.png",
			"http://[fe80::1]/pic.png", "http://[fd12:3456::1]/pic.png", "http://printer.local/pic.png", "http://intranet/pic.png", "file:///etc/passwd",
		]) expect(isSafeRemoteUrl(u), u).toBe(false);
		expect(isSafeRemoteUrl("https://example.com/merlin.png")).toBe(true);
		expect(isSafeRemoteUrl("https://[fc::1]/pic.png")).toBe(true);
		expect(isSafeRemoteUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/pic.png")).toBe(true);
		expect(validNum(500, 1, 4, 16)).toBe(4);
		expect(validNum(8, 1, 4, 16)).toBe(8);

		const origImage = globalThis.Image, origCreate = URL.createObjectURL, origRevoke = URL.revokeObjectURL;
		let canvasW = 0, canvasH = 0, fakeNatW = 100, fakeNatH = 100;
		try {
			class FakeImage {
				naturalWidth = fakeNatW; naturalHeight = fakeNatH;
				onload: (() => void) | null = null; onerror: (() => void) | null = null;
				set src(v: string) { if (v) queueMicrotask(() => this.onload?.()); }
			}
			(globalThis as unknown as { Image: typeof FakeImage }).Image = FakeImage;
			URL.createObjectURL = () => "blob:fake";
			URL.revokeObjectURL = () => {};
			const createCanvas = (): CanvasLike => ({
				set width(v: number) { canvasW = v; }, get width() { return canvasW; },
				set height(v: number) { canvasH = v; }, get height() { return canvasH; },
				getContext: () => ({ drawImage: () => {} }),
				toBlob: (cb) => cb(new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" })),
			});
			expect(await defaultRasterizeSvg(enc('<svg width="100" height="100"></svg>'), 8000, createCanvas, 1000)).not.toBeNull();
			expect([canvasW, canvasH]).toEqual([2048, 2048]);
			fakeNatW = 300; fakeNatH = 150;
			expect(await defaultRasterizeSvg(enc('<svg width="100%" height="100%" viewBox="0 0 100 100"></svg>'), 512, createCanvas, 1000)).not.toBeNull();
			expect([canvasW, canvasH]).toEqual([512, 512]);
			fakeNatW = 64; fakeNatH = 64;
			expect(await defaultRasterizeSvg(enc('<svg width="64" height="64" stroke-width="10%" viewBox="0 0 100 200"></svg>'), 512, createCanvas, 1000)).not.toBeNull();
			expect([canvasW, canvasH]).toEqual([512, 512]);
		} finally {
			globalThis.Image = origImage; URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke;
		}

		const h = makeHarness();
		h.addNote("People/Accept.md", { npcimage: "https://example.com/accept.png" });
		mockedRequestUrl.mockResolvedValue(ok(toBuf(PNG_BYTES)));
		await resolvePortrait(new PortraitCache(h.app, () => makeSettings(), defaultBitmapDecoder()), "People/Accept.md", "https://example.com/accept.png");
		const firstReq = mockedRequestUrl.mock.calls[0]?.[0] as { headers?: Record<string, string> };
		expect(firstReq.headers?.Accept).toContain("image/webp");
		expect(firstReq.headers?.Accept).not.toBe("image/*");
	});
});

describe("vault event routing", () => {
	it("ignores plugin-created portraits and refreshes on external changes", async () => {
		const h = makeHarness();
		const note = h.addNote("People/Merlin.md", { ally: "[[Arthur]]", npcimage: "https://example.com/merlin.png" });
		h.addFolder("Relations Portraits");
		const cache = new PortraitCache(h.app, () => makeSettings(), defaultBitmapDecoder());
		const onGraphInvalidateAndRefresh = vi.fn();
		const handlers = createVaultEventHandlers({ portraitCache: cache, onGraphInvalidateAndRefresh });

		handlers.onMetadataResolved();
		expect(onGraphInvalidateAndRefresh).toHaveBeenCalledTimes(1);
		onGraphInvalidateAndRefresh.mockClear();

		mockedRequestUrl.mockResolvedValue(ok(toBuf(PNG_BYTES)));
		h.addNote("People/Arthur.md", { npcimage: "https://example.com/arthur.png" });
		const origCreateBinary = h.createBinary.getMockImplementation()!;
		h.createBinary.mockImplementationOnce(async (path, data) => {
			const created = await origCreateBinary(path, data);
			handlers.onVaultCreate(created);
			handlers.onMetadataChanged(created);
			return created;
		});
		await resolvePortrait(cache, "People/Arthur.md", "https://example.com/arthur.png");
		const createdFile = h.entries.get([...h.entries.keys()].find((p) => p.includes("Arthur-"))!) as TFile;
		handlers.onVaultCreate(createdFile);
		handlers.onMetadataChanged(createdFile);
		expect(onGraphInvalidateAndRefresh).not.toHaveBeenCalled();

		const manual = h.addFile("Relations Portraits/Manual.png");
		for (const trigger of [
			() => handlers.onVaultCreate(manual),
			() => handlers.onVaultRename(manual, "Relations Portraits/Manual-old.png"),
			() => handlers.onVaultDelete(createdFile),
			() => handlers.onMetadataChanged(note),
		]) {
			trigger();
			expect(onGraphInvalidateAndRefresh).toHaveBeenCalledTimes(1);
			onGraphInvalidateAndRefresh.mockClear();
		}
	});

	it("reports a moved portrait folder so the setting can follow it", () => {
		const h = makeHarness(), settings = makeSettings({ portraitFolder: "Art/Portraits" });
		const cache = new PortraitCache(h.app, () => settings, defaultBitmapDecoder());
		const onPortraitFolderMoved = vi.fn();
		const handlers = createVaultEventHandlers({ portraitCache: cache, onGraphInvalidateAndRefresh: vi.fn(), onPortraitFolderMoved });

		handlers.onVaultRename(h.addFolder("Media"), "Art");
		expect(onPortraitFolderMoved).toHaveBeenCalledWith("Media/Portraits");
		onPortraitFolderMoved.mockClear();
		handlers.onVaultRename(h.addFolder("Art/Faces"), "Art/Portraits");
		expect(onPortraitFolderMoved).toHaveBeenCalledWith("Art/Faces");
		onPortraitFolderMoved.mockClear();
		handlers.onVaultRename(h.addFolder("Art/Sketches2"), "Art/Sketches");
		handlers.onVaultRename(h.addFile("Art/Portraits/x.png"), "Art/Portraits/y.png");
		handlers.onVaultRename(h.addFolder("Art/Bad#Name"), "Art/Portraits");
		handlers.onVaultRename(h.addFolder("Art/Portraits"), "Art/Portraits");
		expect(onPortraitFolderMoved).not.toHaveBeenCalled();
	});

	it("treats the portrait folder chain and plugin-created files as plugin creates, not user files or sibling folders", async () => {
		const h = makeHarness();
		h.addNote("People/Merlin.md", { npcimage: "https://example.com/merlin.png" });
		mockedRequestUrl.mockResolvedValue(ok(toBuf(PNG_BYTES)));
		const cache = new PortraitCache(h.app, () => makeSettings({ portraitFolder: "Art/Portraits" }), defaultBitmapDecoder());
		await resolvePortrait(cache, "People/Merlin.md", "https://example.com/merlin.png");
		const createdFile = h.entries.get([...h.entries.keys()].find((p) => p.endsWith(".png"))!) as TFile;

		expect(cache.isPluginCreate(h.addFolder("Art"))).toBe(true);
		expect(cache.isPluginCreate(h.addFolder("Art/Portraits"))).toBe(true);
		expect(cache.isPluginCreate(createdFile)).toBe(true);
		expect(cache.isPluginCreate(h.addFolder("Art/Sketches"))).toBe(false);
		expect(cache.isPluginCreate(h.addFile("Art/Portraits/Manual.png"))).toBe(false);
	});
});
