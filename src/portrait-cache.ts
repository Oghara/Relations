import { FileManager, MetadataCache, normalizePath, requestUrl, TAbstractFile, TFile, TFolder, Vault } from "obsidian";
import type { RelationsSettings } from "./types";
import {
	CanvasLike, defaultRasterizeSvg, EncodedImage, ImageBitmapLike, ImageCodec, processPortraitImage, withTimeout,
} from "./portrait-image";
import { isSafeRemoteUrl, normalizePortraitFolder, sanitizePortraitBasename, stripUrlFragment } from "./portrait-paths";

const INITIAL_RETRY_MS = 30_000;
const MAX_RETRY_MS = 10 * 60_000;
const REFUSAL_TTL_MS = 15 * 60_000;
const DEFAULT_TIMEOUT_MS = 20_000;
// A timed-out request holds its download slot for at most this long after timing out.
const DEFAULT_STALE_REQUEST_MS = 60_000;
const DEFAULT_MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;
const DEFAULT_CONCURRENT_DOWNLOADS = 4;
const URL_HASH_BYTES = 6; // 12 hex chars
const ACCEPT_IMAGE_HEADER = "image/webp,image/png,image/jpeg,image/gif,image/avif,image/bmp,image/x-icon,image/svg+xml;q=0.9";
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"]);
const PERMANENT_HTTP_REFUSALS = new Set([400, 401, 403, 404, 410, 451]);
const utf8Encoder = new TextEncoder();

export const MAX_PORTRAIT_DIMENSION_PX = 16_384;

type PortraitOutcome = { status: "saved"; resourceUrl: string } | { status: "fallback" } | { status: "blocked" };
type DownloadFailure = Exclude<PortraitOutcome, { status: "saved" }>;
type DownloadOutcome = { status: "saved"; file: TFile } | DownloadFailure;
type TrackRequest = (request: Promise<unknown>, staleMs: number) => void;
type UrlStatus = { kind: "blocked" } | { kind: "refused"; until: number } | { kind: "retry"; until: number; attempts: number };

export interface PortraitCacheApp {
	vault: Pick<Vault, "getAbstractFileByPath" | "createFolder" | "createBinary" | "getResourcePath">;
	metadataCache: { fileToLinktext?: MetadataCache["fileToLinktext"]; getFileCache?: MetadataCache["getFileCache"] };
	fileManager: Pick<FileManager, "processFrontMatter">;
}

export interface PortraitCacheOptions {
	decodeImage?: (blob: Blob) => Promise<ImageBitmapLike>;
	createCanvas?: () => CanvasLike;
	rasterizeSvg?: (rawBytes: ArrayBuffer, maxDimensionPx: number) => Promise<EncodedImage | null>;
	requestTimeoutMs?: number;
	staleRequestMs?: number;
	maxDownloadBytes?: number;
	maxConcurrentDownloads?: number;
}

export const validNum = (val: unknown, min: number, fallback: number, max = Infinity): number =>
	typeof val === "number" && isFinite(val) && val >= min && val <= max ? val : fallback;

/** Whether a graph node's remote portrait gets saved: the focused note always, every note only when opted in. */
export const savesPortraitFor = (
	settings: Pick<RelationsSettings, "saveRemotePortraits" | "saveAllGraphPortraits">, nodeId: string, focusedId?: string,
): boolean => settings.saveRemotePortraits && (settings.saveAllGraphPortraits || nodeId === focusedId);

function dedupe<T>(map: Map<string, Promise<T>>, key: string, fn: () => Promise<T>): Promise<T> {
	const cur = map.get(key);
	if (cur) return cur;
	const task = fn().finally(() => { if (map.get(key) === task) map.delete(key); });
	map.set(key, task);
	return task;
}

const matchesPath = (candidate: string, base: string, folder: boolean): boolean =>
	candidate === base || (folder && candidate.startsWith(`${base}/`));

/** The URL hash in a saved portrait's name (with an optional numeric collision suffix), or null for other files. */
function savedNameHash(name: string): string | null {
	const dot = name.lastIndexOf(".");
	if (dot <= 0 || !IMAGE_EXTS.has(name.slice(dot + 1).toLowerCase())) return null;
	return /-([0-9a-f]{12})(?:-(?:[2-9]|[1-9]\d{1,10}))?$/.exec(name.slice(0, dot))?.[1] ?? null;
}

async function urlHashHex(url: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8Encoder.encode(url)));
	return Array.from(digest.subarray(0, URL_HASH_BYTES), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Downloads remote portraits into the vault, validates/resizes them, and rewrites note frontmatter to local wikilinks. */
export class PortraitCache {
	private readonly urlMap = new Map<string, string>();
	private readonly urlHashes = new Map<string, string>();
	// Saved portraits in the portrait folder by URL hash; rebuilt when the folder or its size changes.
	private folderIndex: { folder: TFolder; size: number; byHash: Map<string, TFile> } | null = null;
	private readonly urlStatus = new Map<string, UrlStatus>();
	private readonly pendingDownloads = new Map<string, Promise<DownloadOutcome>>();
	private readonly pendingRewriteChains = new Map<TFile, Promise<void>>();
	private readonly folderCreates = new Map<string, Promise<void>>();
	private readonly inFlightCreates = new Set<string>();
	private readonly createdPaths = new Set<string>();
	private readonly downloadQueue: Array<(acquired: boolean) => void> = [];
	private readonly staleTimers = new Set<ReturnType<typeof setTimeout>>();
	private readonly disposeController = typeof AbortController === "function" ? new AbortController() : null;
	private activeDownloads = 0;
	private disposed = false;

	private readonly codec: ImageCodec;
	private readonly requestTimeoutMs: number;
	private readonly staleRequestMs: number;
	private readonly maxDownloadBytes: number;
	private readonly maxConcurrentDownloads: number;

	constructor(
		private readonly app: PortraitCacheApp,
		private readonly getSettings: () => RelationsSettings,
		options: PortraitCacheOptions = {},
	) {
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.staleRequestMs = options.staleRequestMs ?? DEFAULT_STALE_REQUEST_MS;
		this.maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
		this.maxConcurrentDownloads = Math.max(1, Math.floor(options.maxConcurrentDownloads ?? DEFAULT_CONCURRENT_DOWNLOADS));
		const createCanvas = options.createCanvas ?? ((): CanvasLike => document.createElement("canvas"));
		this.codec = {
			createCanvas,
			decodeImage: options.decodeImage ?? ((blob) =>
				typeof globalThis.createImageBitmap === "function"
					? globalThis.createImageBitmap(blob)
					: Promise.reject(new Error("createImageBitmap is not available"))),
			rasterizeSvg: options.rasterizeSvg ?? ((rawBytes, maxDim) =>
				defaultRasterizeSvg(rawBytes, maxDim, createCanvas, this.requestTimeoutMs, this.disposeController?.signal)),
		};
	}

	dispose(): void {
		this.disposed = true;
		this.disposeController?.abort();
		for (const timer of this.staleTimers) clearTimeout(timer);
		this.staleTimers.clear();
		this.pumpDownloadQueue();
	}

	clearRetryCache(): void { this.urlStatus.clear(); }
	isPluginFile(path: string): boolean { return this.inFlightCreates.has(path) || this.createdPaths.has(path); }

	/** True for files/folders this plugin creates: in flight, created this session, or part of the portrait folder path. */
	isPluginCreate(file: TAbstractFile): boolean {
		if (this.inFlightCreates.has(file.path) || this.createdPaths.has(file.path)) return true;
		const folder = normalizePortraitFolder(this.getSettings().portraitFolder);
		return file instanceof TFolder && (folder === file.path || folder.startsWith(`${file.path}/`));
	}

	/** Render hint before `resolvePortraitOutcome` settles: the saved copy's resource URL if one is known, else null. */
	peekSavedResource(rawUrl: string): string | null {
		const file = this.findCachedFileSync(stripUrlFragment(rawUrl.trim()));
		return file ? this.app.vault.getResourcePath(file) : null;
	}

	private findCachedFileSync(canonicalUrl: string): TFile | null {
		const path = this.urlMap.get(canonicalUrl);
		if (!path) return null;
		const file = this.app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) return file;
		this.urlMap.delete(canonicalUrl);
		return null;
	}

	private findExistingByHash(folder: string, hash: string): TFile | null {
		const dir = this.app.vault.getAbstractFileByPath(folder);
		if (!(dir instanceof TFolder)) return null;
		const index = this.folderIndex;
		const fresh = index && index.folder === dir && index.size === dir.children.length;
		const hit = fresh ? index.byHash.get(hash) : undefined;
		if (fresh && (!hit || (this.isFilePresent(hit) && hit.path === `${dir.path}/${hit.name}` && savedNameHash(hit.name) === hash))) return hit ?? null;
		const byHash = new Map<string, TFile>();
		for (const child of dir.children) {
			const h = child instanceof TFile ? savedNameHash(child.name) : null;
			if (h && !byHash.has(h)) byHash.set(h, child as TFile);
		}
		this.folderIndex = { folder: dir, size: dir.children.length, byHash };
		return byHash.get(hash) ?? null;
	}

	private async hashOf(canonicalUrl: string): Promise<string> {
		let hash = this.urlHashes.get(canonicalUrl);
		if (!hash) {
			hash = await urlHashHex(canonicalUrl);
			this.urlHashes.set(canonicalUrl, hash);
		}
		return hash;
	}

	private async hasSavedCopy(rawUrl: string): Promise<boolean> {
		const canonical = stripUrlFragment(rawUrl.trim());
		if (this.findCachedFileSync(canonical)) return true;
		const hash = await this.hashOf(canonical);
		return !!this.findExistingByHash(normalizePortraitFolder(this.getSettings().portraitFolder), hash);
	}

	async resolvePortraitOutcome(
		notePath: string, rawUrl: string, { save = true }: { save?: boolean } = {},
	): Promise<PortraitOutcome> {
		if (!this.canSave()) return { status: "fallback" };
		const imageProperty = this.getSettings().imageProperty;
		const note = save ? this.app.vault.getAbstractFileByPath(notePath) : null;
		const trimmed = rawUrl.trim();
		if (!isSafeRemoteUrl(trimmed)) return { status: "blocked" };

		const canonical = stripUrlFragment(trimmed);
		let file = this.findCachedFileSync(canonical);
		let hash = "";
		if (!file) {
			hash = await this.hashOf(canonical);
			if (!this.canSave()) return { status: "fallback" };
			file = this.findExistingByHash(normalizePortraitFolder(this.getSettings().portraitFolder), hash);
			if (file) this.urlMap.set(canonical, file.path);
		}

		if (!file) {
			const st = this.urlStatus.get(canonical);
			if (st?.kind === "blocked") return { status: "blocked" };
			let download = this.pendingDownloads.get(canonical);
			if (!download) {
				if (!save || (st && st.until > Date.now())) return { status: "fallback" };
				if (st?.kind === "refused") this.urlStatus.delete(canonical);
				download = this.downloadAndSave(notePath, canonical, hash);
			}
			const outcome = await download;
			if (outcome.status !== "saved") return outcome;
			file = outcome.file;
		}

		if (note instanceof TFile && this.isFilePresent(note)) {
			await this.rewriteNoteFrontmatter(note.path, trimmed, file, { imageProperty }).catch(() => {});
		}
		if (!this.canSave() || !this.isFilePresent(file)) return { status: "fallback" };
		return { status: "saved", resourceUrl: this.app.vault.getResourcePath(file) };
	}

	async rewriteNoteFrontmatter(
		notePath: string, expectedUrl: string, savedFile: TFile,
		{ imageProperty = this.getSettings().imageProperty }: { imageProperty?: string } = {},
	): Promise<void> {
		const noteFile = this.app.vault.getAbstractFileByPath(notePath);
		if (!(noteFile instanceof TFile)) return;
		const expected = expectedUrl.trim();
		// Rewrites of one note run one at a time; a repeated rewrite finds the wikilink already there and no-ops.
		const next: Promise<void> = (this.pendingRewriteChains.get(noteFile) ?? Promise.resolve())
			.catch(() => {})
			.then(() => this.runRewrite(noteFile, imageProperty, expected, savedFile))
			.finally(() => { if (this.pendingRewriteChains.get(noteFile) === next) this.pendingRewriteChains.delete(noteFile); });
		this.pendingRewriteChains.set(noteFile, next);
		await next;
	}

	private async runRewrite(noteFile: TFile, prop: string, expected: string, savedFile: TFile): Promise<void> {
		const canRewrite = () => this.canSave() && this.getSettings().imageProperty === prop && this.isFilePresent(savedFile) && this.isFilePresent(noteFile);
		if (!canRewrite()) return;

		const computeLink = (): string | null => {
			const lt = typeof this.app.metadataCache.fileToLinktext === "function"
				? this.app.metadataCache.fileToLinktext(savedFile, noteFile.path) : savedFile.path;
			return /[#^[\]|]/.test(lt) ? null : `[[${lt}]]`;
		};
		if (!computeLink()) return;

		// An http(s) source is replaced only when it's an earlier portrait URL (one with a saved copy),
		// so a credit or artist link someone keeps there survives.
		const srcProp = `${prop}-source`;
		const priorSrc: unknown = this.app.metadataCache.getFileCache?.(noteFile)?.frontmatter?.[srcProp];
		const replaceableSrc = typeof priorSrc === "string" && /^https?:\/\//i.test(priorSrc.trim()) && await this.hasSavedCopy(priorSrc)
			? priorSrc.trim() : null;
		if (!canRewrite()) return;

		await this.app.fileManager.processFrontMatter(noteFile, (fm: Record<string, unknown>) => {
			if (!canRewrite()) return;
			const raw = fm[prop], cur = Array.isArray(raw) ? raw[0] : raw;
			if (typeof cur !== "string" || cur.trim() !== expected) return;
			const wikilink = computeLink();
			if (!wikilink) return;
			if (Array.isArray(raw)) raw[0] = wikilink;
			else fm[prop] = wikilink;
			const src = fm[srcProp];
			if (src == null || (typeof src === "string" && !src.trim()) || (replaceableSrc !== null && typeof src === "string" && src.trim() === replaceableSrc)) {
				fm[srcProp] = expected;
			}
		});
	}

	/** Remaps cached paths; returns the portrait folder's new path when this rename moved it (or a parent folder). */
	handleRename(file: TAbstractFile, oldPath: string): string | null {
		this.folderIndex = null;
		const isFolder = file instanceof TFolder;
		const remap = (p: string) => file.path + p.slice(oldPath.length);
		for (const [url, p] of this.urlMap) if (matchesPath(p, oldPath, isFolder)) this.urlMap.set(url, remap(p));
		for (const p of [...this.createdPaths]) {
			if (matchesPath(p, oldPath, isFolder)) { this.createdPaths.delete(p); this.createdPaths.add(remap(p)); }
		}
		const folder = normalizePortraitFolder(this.getSettings().portraitFolder);
		if (!isFolder || !matchesPath(folder, oldPath, true)) return null;
		const moved = remap(folder);
		return moved !== folder && normalizePortraitFolder(moved) === moved ? moved : null;
	}

	handleDelete(file: TAbstractFile): void {
		this.folderIndex = null;
		const live = this.app.vault.getAbstractFileByPath(file.path);
		if (live && live !== file) return;
		const isFolder = file instanceof TFolder;
		for (const [url, p] of this.urlMap) if (matchesPath(p, file.path, isFolder)) this.urlMap.delete(url);
		for (const p of this.createdPaths) if (matchesPath(p, file.path, isFolder)) this.createdPaths.delete(p);
	}

	private canSave(): boolean { return !this.disposed && this.getSettings().saveRemotePortraits; }
	private isFilePresent(file: TFile): boolean { return this.app.vault.getAbstractFileByPath(file.path) === file; }

	private rejectDownload(url: string, kind: "blocked" | "refused"): DownloadFailure {
		this.urlStatus.set(url, kind === "blocked" ? { kind } : { kind, until: Date.now() + REFUSAL_TTL_MS });
		return { status: kind === "blocked" ? "blocked" : "fallback" };
	}

	private downloadAndSave(notePath: string, canonicalUrl: string, hash: string): Promise<DownloadOutcome> {
		return dedupe(this.pendingDownloads, canonicalUrl, () =>
			this.withDownloadSlot(async (trackRequest): Promise<DownloadOutcome> => {
				try {
					if (!this.canSave()) return { status: "fallback" };
					const cached = this.findCachedFileSync(canonicalUrl);
					if (cached) return { status: "saved", file: cached };

					const req = requestUrl({ url: canonicalUrl, headers: { Accept: ACCEPT_IMAGE_HEADER }, throw: false });
					// Obsidian keeps timed-out requests running; hold the slot until they settle or go stale.
					trackRequest(req, this.requestTimeoutMs + this.staleRequestMs);
					const fetched = await withTimeout(req, this.requestTimeoutMs, this.disposeController?.signal);
					if (PERMANENT_HTTP_REFUSALS.has(fetched.status)) return this.rejectDownload(canonicalUrl, "refused");
					if (fetched.status < 200 || fetched.status >= 300) { this.markRetry(canonicalUrl); return { status: "fallback" }; }

					const rawBytes = fetched.arrayBuffer;
					if (!rawBytes?.byteLength || rawBytes.byteLength > this.maxDownloadBytes) return this.rejectDownload(canonicalUrl, "refused");
					const maxDim = Math.floor(validNum(this.getSettings().portraitMaxDimensionPx, 0, 512, MAX_PORTRAIT_DIMENSION_PX));
					const processed = await processPortraitImage(rawBytes, maxDim, this.codec);
					if (processed.status !== "ok") return this.rejectDownload(canonicalUrl, processed.status);
					if (!this.canSave()) return { status: "fallback" };

					const folder = normalizePortraitFolder(this.getSettings().portraitFolder);
					await this.ensureFolderPath(folder);
					if (!this.canSave()) return { status: "fallback" };

					const urlHash = hash || await this.hashOf(canonicalUrl);
					let file = this.findExistingByHash(folder, urlHash);
					if (!file) {
						const name = sanitizePortraitBasename(notePath.slice(notePath.lastIndexOf("/") + 1).replace(/\.md$/i, ""));
						const savePath = this.pickAvailablePath(folder, name, urlHash, processed.image.ext);
						this.inFlightCreates.add(savePath);
						try { file = await this.app.vault.createBinary(savePath, processed.image.data); } finally {
							this.inFlightCreates.delete(savePath);
						}
						this.createdPaths.add(file.path);
					}

					this.urlMap.set(canonicalUrl, file.path);
					this.urlStatus.delete(canonicalUrl);
					return { status: "saved", file };
				} catch {
					if (!this.disposed) this.markRetry(canonicalUrl);
					return { status: "fallback" };
				}
			}, { status: "fallback" }));
	}

	private pumpDownloadQueue(): void {
		while (this.downloadQueue.length && (this.disposed || this.activeDownloads < this.maxConcurrentDownloads)) {
			const next = this.downloadQueue.shift()!;
			if (this.disposed) next(false);
			else { this.activeDownloads++; next(true); }
		}
	}

	/**
	 * Run `fn` holding one download slot; queued callers get `fallback` on dispose.
	 * If `requestUrl` times out, the slot stays held until that request settles or hits its stale window.
	 */
	private async withDownloadSlot<T>(fn: (trackRequest: TrackRequest) => Promise<T>, fallback: T): Promise<T> {
		if (this.disposed) return fallback;
		if (this.activeDownloads < this.maxConcurrentDownloads) this.activeDownloads++;
		else if (!(await new Promise<boolean>((resolve) => this.downloadQueue.push(resolve)))) return fallback;

		let unsettled = 0, fnDone = false, slotReleased = false;
		const tryRelease = () => {
			if (slotReleased || !fnDone || unsettled > 0) return;
			slotReleased = true;
			this.activeDownloads--;
			this.pumpDownloadQueue();
		};
		const trackRequest: TrackRequest = (request, staleMs) => {
			unsettled++;
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				if (timer !== null) { clearTimeout(timer); this.staleTimers.delete(timer); }
				unsettled--;
				tryRelease();
			};
			const timer = isFinite(staleMs) ? setTimeout(finish, staleMs) : null;
			if (timer !== null) this.staleTimers.add(timer);
			void request.then(finish, finish);
		};

		try { return await fn(trackRequest); } finally { fnDone = true; tryRelease(); }
	}

	private async ensureFolderPath(folder: string): Promise<void> {
		let cur = "";
		for (const seg of folder.split("/")) {
			if (!seg) continue;
			const path = cur = cur ? `${cur}/${seg}` : seg;
			const exists = () => this.app.vault.getAbstractFileByPath(path) instanceof TFolder;
			if (exists()) continue;
			await dedupe(this.folderCreates, path, async () => {
				if (!this.canSave() || exists()) return;
				this.inFlightCreates.add(path);
				try { await this.app.vault.createFolder(path); } catch (err) {
					if (exists()) return;
					await new Promise<void>((r) => setTimeout(r, 0));
					if (!exists()) throw err;
				} finally { this.inFlightCreates.delete(path); }
			});
		}
	}

	private pickAvailablePath(folder: string, name: string, hash: string, ext: string): string {
		for (let n = 1; ; n++) {
			const candidate = normalizePath(`${folder}/${name}-${hash}${n === 1 ? "" : `-${n}`}.${ext}`);
			if (!this.inFlightCreates.has(candidate) && !this.app.vault.getAbstractFileByPath(candidate)) return candidate;
		}
	}

	private markRetry(canonicalUrl: string): void {
		const prev = this.urlStatus.get(canonicalUrl);
		const attempts = (prev?.kind === "retry" ? prev.attempts : 0) + 1;
		this.urlStatus.set(canonicalUrl, {
			kind: "retry",
			until: Date.now() + Math.min(MAX_RETRY_MS, INITIAL_RETRY_MS * Math.pow(2, attempts - 1)),
			attempts,
		});
	}
}

/** Routes vault and metadata events to the graph and portrait cache, ignoring plugin-created portrait files. */
export function createVaultEventHandlers(deps: {
	portraitCache: Pick<PortraitCache, "isPluginCreate" | "isPluginFile" | "handleDelete" | "handleRename">;
	onGraphInvalidateAndRefresh: () => void;
	onPortraitFolderMoved?: (newFolder: string) => void;
}) {
	let metadataResolved = false, dirtyForResolved = false;
	const trigger = () => { dirtyForResolved = true; deps.onGraphInvalidateAndRefresh(); };
	return {
		onMetadataChanged: (file: TFile) => { if (!deps.portraitCache.isPluginFile(file.path)) trigger(); },
		onMetadataResolved: () => {
			const first = !metadataResolved;
			metadataResolved = true;
			if (first || dirtyForResolved) { dirtyForResolved = false; deps.onGraphInvalidateAndRefresh(); }
		},
		onVaultRename: (file: TAbstractFile, oldPath: string) => {
			const movedFolder = deps.portraitCache.handleRename(file, oldPath);
			if (movedFolder) deps.onPortraitFolderMoved?.(movedFolder);
			trigger();
		},
		onVaultDelete: (file: TAbstractFile) => { deps.portraitCache.handleDelete(file); trigger(); },
		onVaultCreate: (file: TAbstractFile) => { if (!deps.portraitCache.isPluginCreate(file)) trigger(); },
	};
}
