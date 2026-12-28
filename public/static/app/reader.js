import {
	buildParsedArticleDocument,
	createReaderLoadingState,
	createVideoIframe,
	fetchParsedArticle,
	floatReaderChrome,
	focusReaderFrame,
	getReaderSourceUrl,
	lockBackgroundScroll,
	mountPdfReader,
	openReaderOriginal,
	resetEpubReader,
	resetReaderChrome,
	revokeReaderBlobUrl,
	setReaderDisplayMenuOpen,
	setReaderSidebarOpen,
	showReaderError,
	syncOpenArticleTheme,
	syncPdfReaderTheme,
	toggleReaderSidebar,
	unlockBackgroundScroll,
} from "./reader-display.js";
import {
	handleEpubPageKey,
	openEpubReader,
	syncEpubReaderTheme,
} from "./reader-epub.js";
import { initReaderHighlights } from "./reader-highlights.js";
import { initReaderProgress } from "./reader-progress.js";
import { dom, state } from "./shared.js";
import {
	getAuthorizedItemUrl,
	getItemProgressInfo,
	shouldIgnoreKeyboardShortcut,
} from "./utils.js";

const HOVER_DELAY_MS = 120;
const PRELOAD_MAX_AGE_MS = 60_000;

export function initReader(app) {
	const readerApi = {
		openReaderOriginal,
		setReaderSidebarOpen,
		toggleReaderSidebar,
	};
	Object.assign(readerApi, initReaderProgress());
	Object.assign(readerApi, initReaderHighlights(app));

	function getArticleErrorActions() {
		return [{ label: "Open original", onClick: openReaderOriginal }];
	}

	function setFontControlsVisible(visible) {
		const controls = document.querySelector(".reader-font-controls");
		if (controls) controls.hidden = !visible;
	}

	// Resting the mouse on a title starts loading it, so the click feels instant.
	let preload = null;
	const failedPreloads = new Set();
	function preloadArticle(id) {
		const item = state.itemsById.get(id);
		if (
			item?.type !== "article" ||
			item.url.startsWith("/") ||
			state.isUnauthorized ||
			failedPreloads.has(id) ||
			(preload?.id === id && Date.now() - preload.at < PRELOAD_MAX_AGE_MS)
		)
			return;
		const request = fetch(`/api/items/${id}/content`).catch(() => null);
		request.then((response) => {
			if (!response?.ok) failedPreloads.add(id);
		});
		preload = { id, url: item.url, at: Date.now(), request };
	}
	function takePreload(id, url) {
		const found = preload;
		if (found?.id !== Number(id)) return null;
		preload = null;
		return found.url === url && Date.now() - found.at < PRELOAD_MAX_AGE_MS
			? found.request
			: null;
	}
	let hoverTimer = null;
	dom.itemsList?.addEventListener("pointerover", (event) => {
		clearTimeout(hoverTimer);
		if (event.pointerType !== "mouse") return;
		const title = event.target.closest?.(".item-title");
		const id = Number(title?.closest(".item")?.dataset.id);
		if (id) hoverTimer = setTimeout(() => preloadArticle(id), HOVER_DELAY_MS);
	});
	dom.itemsList?.addEventListener("pointerleave", () =>
		clearTimeout(hoverTimer),
	);

	async function openReader(
		id,
		itemUrl,
		title,
		type,
		{ fromHistory = false } = {},
	) {
		if (!fromHistory) {
			const hash = `#item=${id}`;
			if (location.hash !== hash) history.pushState({ reader: true }, "", hash);
		}
		readerApi.flushPendingProgressSave?.();
		resetReaderChrome();
		resetEpubReader();
		readerApi.stopArticleProgressPoll?.();
		readerApi.stopMobileSelectionPoll?.();
		// Moving straight to another item skips closeReader, so refresh the row
		// of the one being left here.
		const previousId = state.currentReaderId;
		state.currentReaderId = id;
		if (previousId && previousId !== id) app.refreshReaderItem?.(previousId);
		state.readerIframe = null;
		state.currentHighlights = [];

		lockBackgroundScroll();
		if (dom.readerModal) dom.readerModal.style.display = "flex";
		if (dom.readerTitle) dom.readerTitle.textContent = title;
		// Name the tab and history entry after what is being read.
		document.title = title ? `${title} · Reading List` : "Reading List";
		if (dom.readerOpenOriginal) {
			dom.readerOpenOriginal.href = getAuthorizedItemUrl(itemUrl);
		}
		setReaderSidebarOpen(false);

		// Text size only applies to articles and EPUBs.
		setFontControlsVisible(
			type !== "pdf" &&
				type !== "video" &&
				type !== "podcast" &&
				!itemUrl.toLowerCase().endsWith(".pdf"),
		);

		const currentItem = state.itemsById.get(Number(id));
		const itemProgress = getItemProgressInfo(currentItem);
		if (itemProgress) {
			readerApi.setReaderProgress?.(
				true,
				itemProgress.ratio,
				itemProgress.label,
			);
		} else if (type !== "video" && type !== "podcast") {
			readerApi.setReaderProgress?.(true, 0, "0%");
		} else {
			readerApi.setReaderProgress?.(false);
		}

		if (dom.readerContent) {
			dom.readerContent.replaceChildren(createReaderLoadingState());
		}

		clearTimeout(hoverTimer);
		const highlightsLoaded = Promise.resolve(
			readerApi.loadHighlights?.(id),
		).catch(() => {});

		if (type === "video") {
			const youtubeMatch = itemUrl.match(
				/(?:youtube\.com\/watch\?v=|youtu\.be\/)([^&?]+)/,
			);
			const vimeoMatch = itemUrl.match(/vimeo\.com\/(\d+)/);

			if (youtubeMatch && dom.readerContent) {
				dom.readerContent.replaceChildren(
					createVideoIframe(
						`https://www.youtube.com/embed/${youtubeMatch[1]}`,
						"accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture",
					),
				);
				return;
			}
			if (vimeoMatch && dom.readerContent) {
				dom.readerContent.replaceChildren(
					createVideoIframe(`https://player.vimeo.com/video/${vimeoMatch[1]}`),
				);
				return;
			}
		}

		if (type === "pdf" || itemUrl.toLowerCase().endsWith(".pdf")) {
			await highlightsLoaded;
			// Another item may have been opened while highlights loaded.
			if (state.currentReaderId !== id) return;
			const fileUrl = getReaderSourceUrl(itemUrl, "pdf");
			if (!fileUrl) {
				showReaderError(itemUrl, "This PDF URL is not supported.");
				return;
			}
			mountPdfReader(fileUrl, id, readerApi);
			return;
		}

		if (type === "ebook" || /\.epub$/i.test(itemUrl)) {
			await highlightsLoaded;
			if (state.currentReaderId !== id) return;
			await openEpubReader(itemUrl, readerApi);
			return;
		}

		// Prefer the saved clean copy. Fall back to the live proxy, which also
		// handles podcasts/videos, PDFs behind extension-less links, and reports
		// paywall/timeout reasons.
		let data = await fetchParsedArticle(
			`/api/items/${id}/content`,
			takePreload(id, itemUrl),
		);
		const proxyUrl = getReaderSourceUrl(itemUrl, "article");
		if (data.error && data.error !== "Session ended" && proxyUrl)
			data = await fetchParsedArticle(proxyUrl);
		if (state.currentReaderId !== id) return;
		if (data.error) {
			showReaderError(
				itemUrl,
				data.message || "Failed to load content",
				getArticleErrorActions(),
				{ includeOpenOriginal: false },
			);
			return;
		}

		if (data.type === "html") {
			setFontControlsVisible(true);
			const iframe = document.createElement("iframe");
			iframe.sandbox = "allow-same-origin allow-popups";
			if (!dom.readerContent) return;

			revokeReaderBlobUrl();
			dom.readerContent.replaceChildren(iframe);
			state.readerIframe = iframe;

			const articleDocument =
				typeof data.byline === "string" || typeof data.excerpt === "string"
					? buildParsedArticleDocument(data)
					: data.content;

			state.readerBlobUrl = URL.createObjectURL(
				new Blob([articleDocument], { type: "text/html" }),
			);
			iframe.src = state.readerBlobUrl;
			// The text doesn't wait for highlights; they are drawn once both arrive.
			highlightsLoaded.then(() => {
				if (state.readerIframe === iframe)
					readerApi.scheduleApplyHighlightsToDocument?.();
			});

			iframe.onload = () => {
				revokeReaderBlobUrl();
				focusReaderFrame(iframe);
				syncOpenArticleTheme();
				floatReaderChrome(iframe);
				readerApi.scheduleApplyHighlightsToDocument?.();
				readerApi.setupIframeSelectionListener?.();
				readerApi.setupArticleProgressTracking?.(itemUrl);
			};

			setTimeout(() => {
				syncOpenArticleTheme();
				readerApi.scheduleApplyHighlightsToDocument?.();
				readerApi.setupIframeSelectionListener?.();
				readerApi.setupArticleProgressTracking?.(itemUrl);
			}, 100);
			return;
		}

		if (data.type === "pdf") {
			await highlightsLoaded;
			if (state.currentReaderId !== id) return;
			setFontControlsVisible(false);
			const fileUrl = getReaderSourceUrl(data.url, "pdf");
			if (!fileUrl) {
				showReaderError(itemUrl, "This PDF URL is not supported.");
				return;
			}
			mountPdfReader(fileUrl, id, readerApi);
			return;
		}

		showReaderError(
			itemUrl,
			`This content type (${data.contentType || "unknown"}) cannot be displayed inline.`,
		);
	}

	function closeReader({ fromHistory = false } = {}) {
		if (!fromHistory && location.hash.startsWith("#item=")) {
			if (history.state?.reader) {
				history.back();
				return;
			}
			history.replaceState({}, "", location.pathname + location.search);
		}
		const closedItemId = state.currentReaderId;
		document.title = "Reading List";
		resetReaderChrome();
		resetEpubReader();
		revokeReaderBlobUrl();
		readerApi.stopArticleProgressPoll?.();
		readerApi.stopMobileSelectionPoll?.();
		setReaderSidebarOpen(false);
		readerApi.setReaderProgress?.(false);
		readerApi.flushPendingProgressSave?.();

		if (dom.readerModal) dom.readerModal.style.display = "none";
		if (dom.readerContent) dom.readerContent.replaceChildren();
		state.currentReaderId = null;
		state.readerIframe = null;
		state.currentHighlights = [];
		state.pendingScrollHighlightId = null;
		readerApi.hideSelectionPopup?.();
		readerApi.closeNoteModal?.();
		unlockBackgroundScroll();
		if (closedItemId) app.refreshReaderItem?.(closedItemId);
	}

	Object.assign(readerApi, {
		closeReader,
		openReader,
		setReaderSidebarOpen,
	});

	app.openReader = openReader;
	app.closeReader = closeReader;
	async function syncHistory() {
		const id = Number(new URLSearchParams(location.hash.slice(1)).get("item"));
		if (!id) {
			if (state.currentReaderId) closeReader({ fromHistory: true });
			return;
		}
		if (state.currentReaderId === id) return;
		let item = state.itemsById.get(id);
		if (!item) {
			const response = await fetch(`/api/items/${id}`).catch(() => null);
			if (!response?.ok) return;
			item = await response.json();
			state.itemsById.set(id, item);
		}
		await openReader(item.id, item.url, item.title, item.type, {
			fromHistory: true,
		});
	}
	window.addEventListener("message", (event) => {
		if (
			event.origin === location.origin &&
			event.source === state.readerIframe?.contentWindow &&
			event.data?.type === "readinglist:page-rendered"
		)
			readerApi.scheduleApplyHighlightsToDocument?.();
	});
	window.addEventListener("popstate", () => {
		void syncHistory();
	});
	window.addEventListener("reading:library-loaded", () => {
		void syncHistory();
	});

	app.loadAllHighlights = readerApi.loadAllHighlights;

	dom.readerClose?.addEventListener("click", () => closeReader());
	dom.readerToggleNotes?.addEventListener("click", () => {
		setReaderSidebarOpen(dom.readerSidebar?.classList.contains("hidden"));
	});

	dom.readerDisplayToggle?.addEventListener("click", () => {
		setReaderDisplayMenuOpen(
			!dom.readerDisplayMenu?.classList.contains("open"),
		);
	});
	document.addEventListener("click", (event) => {
		if (!event.target.closest?.("#reader-display-menu, #reader-display-toggle"))
			setReaderDisplayMenuOpen(false);
	});
	window.addEventListener("resize", syncOpenArticleTheme);

	document.addEventListener("keydown", (event) => {
		const readerOpen =
			dom.readerModal && dom.readerModal.style.display !== "none";
		const editOpen = dom.editModal && dom.editModal.style.display !== "none";

		if (readerOpen && !editOpen && !shouldIgnoreKeyboardShortcut(event)) {
			if (handleEpubPageKey(event)) {
				event.preventDefault();
				readerApi.hideSelectionPopup?.();
				return;
			}
			const key = event.key.toLowerCase();
			if (key === "o") {
				event.preventDefault();
				openReaderOriginal();
				return;
			}
			if (key === "h") {
				event.preventDefault();
				toggleReaderSidebar();
				return;
			}
			if (key === "t" && state.currentReaderId) {
				event.preventDefault();
				app.openEditModal?.(state.currentReaderId, { focusTagInput: true });
				return;
			}
		}

		// Something inside (like tag suggestions) already used this Escape.
		if (event.key !== "Escape" || event.defaultPrevented) return;

		if (dom.noteModal && dom.noteModal.style.display !== "none") {
			event.preventDefault();
			readerApi.closeNoteModal?.();
		} else if (dom.editModal && dom.editModal.style.display !== "none") {
			event.preventDefault();
			app.closeEditModal?.();
		} else if (readerOpen) {
			event.preventDefault();
			closeReader();
		}

		app.closeItemMenu?.();
		readerApi.hideSelectionPopup?.();
	});

	document.addEventListener("readinglist:themechange", () => {
		syncOpenArticleTheme();
		syncPdfReaderTheme();
		syncEpubReaderTheme();
	});
	document.addEventListener("readinglist:fontsizechange", () => {
		syncOpenArticleTheme();
		syncEpubReaderTheme();
	});
}
