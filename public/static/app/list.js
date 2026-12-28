import { DELETE_TYPE_VALUES } from "./list-constants.js";
import { initListDelete, invalidateListDeleteFacets } from "./list-delete.js";
import { createListEditing } from "./list-edit.js";
import { createListFilters } from "./list-filters.js";
import { createListRenderer } from "./list-render.js";
import { createSavedViews } from "./list-saved-views.js";
import { initListSearch, syncListSearchUi } from "./list-search.js";
import { writeCount } from "./network.js";
import { dom, handleAuthFailure, state } from "./shared.js";
import { showToast } from "./toast.js";
import {
	invalidateItemSearchCache,
	shouldIgnoreKeyboardShortcut,
} from "./utils.js";
import {
	captureProgressSnapshot,
	mergePendingProgress,
} from "./reader-progress.js";

function showView(view) {
	dom.viewTabs.forEach((tab) => {
		tab.classList.toggle("active", tab.dataset.view === view);
		tab.setAttribute("aria-pressed", String(tab.dataset.view === view));
	});

	if (dom.readingListView) {
		dom.readingListView.style.display = view === "reading-list" ? "" : "none";
	}
	if (dom.notesView) {
		dom.notesView.style.display = view === "notes" ? "" : "none";
	}
}

const KEYBOARD_SHORTCUTS = [
	"Keyboard shortcuts",
	"A  Add a link · S  Search",
	"J / K  Next / previous item · Enter  Open",
	"In the reader: O  Open original · H  Notes · T  Edit tags",
	"← / →  Turn EPUB pages · Esc  Close",
].join("\n");

// Coming back to the app after this long checks for changes made elsewhere.
const RESUME_REFRESH_MS = 30_000;

const READ_STATUS_KEY = "reading-list-read-status";
const READ_STATUSES = ["all", "unread", "in-progress"];

function setReadStatus(status) {
	state.readStatus = status;
	try {
		localStorage.setItem(READ_STATUS_KEY, status);
	} catch {}
}

export function initList(app) {
	const filters = createListFilters({ refreshList });
	try {
		const saved = localStorage.getItem(READ_STATUS_KEY);
		if (READ_STATUSES.includes(saved)) state.readStatus = saved;
	} catch {}
	document.querySelectorAll("[data-status]").forEach((button) => {
		button.addEventListener("click", () => {
			setReadStatus(button.dataset.status);
			state.activeSavedViewIds = [];
			refreshList();
		});
	});
	window.addEventListener("reading:clear-filters", () => {
		for (const key of [
			"selectedTypes",
			"selectedTags",
			"excludedTags",
			"selectedDomains",
			"excludedDomains",
			"selectedAuthors",
			"excludedAuthors",
			"searchTokens",
			"activeSavedViewIds",
		])
			state[key] = [];
		state.searchQuery = "";
		setReadStatus("all");
		if (dom.searchInput) dom.searchInput.value = "";
		refreshList();
	});
	window.addEventListener("reading:add", () => app.openAddModal?.("link"));
	const renderer = createListRenderer({
		onToggleInclude: filters.toggleInclude,
		onToggleExclude: filters.toggleExclude,
	});
	const savedViews = createSavedViews({
		closeAllDropdowns: filters.closeAllDropdowns,
		refreshList,
	});
	const editing = createListEditing({
		app,
		loadItems,
		loadTags,
		filterByTag: filters.filterByTag,
	});

	app.loadItems = loadItems;
	app.refreshList = refreshList;
	app.refreshReaderItem = (id) => {
		const item = state.itemsById.get(Number(id));
		if (!item) return;
		invalidateItemSearchCache(item);
		renderer.invalidateItem(item);
		const existing = dom.itemsList?.querySelector(
			`.item[data-id="${Number(id)}"]`,
		);
		const visible = filters.applyClientFilters([item]).length > 0;
		if (existing && visible) renderer.updateItem(item);
		else if (existing) {
			existing.remove();
			if (!dom.itemsList.querySelector(".item")) renderCurrentItems();
			else
				showItemCount(
					filters.applyClientFilters([...state.itemsById.values()]).length,
				);
		} else if (visible) renderCurrentItems();
	};
	app.loadSavedViews = savedViews.loadSavedViews;
	app.loadTags = loadTags;
	app.showView = showView;
	app.closeEditModal = editing.closeEditModal;
	app.openEditModal = editing.openEditModal;
	app.closeItemMenu = editing.closeItemMenu;

	function renderCurrentItems() {
		const visible = filters.applyClientFilters(
			Array.from(state.itemsById.values()),
		);
		renderer.renderItems(visible, { empty: state.itemsById.size === 0 });
		showItemCount(visible.length);
	}

	// Only shown while filters hide part of the library.
	function showItemCount(shown) {
		const count = document.getElementById("library-count");
		if (!count) return;
		const total = state.itemsById.size;
		count.hidden = shown === total || shown === 0;
		count.textContent = `Showing ${shown} of ${total} items`;
	}

	function syncFilterUi() {
		document.querySelectorAll("[data-status]").forEach((button) => {
			button.setAttribute(
				"aria-pressed",
				String(button.dataset.status === state.readStatus),
			);
		});
		filters.syncTypeInputs();
		filters.updateTypeFilterDisplay();
		filters.updateTagDropdownState();
		filters.updateTagFilterDisplay();
		filters.renderFilterChips();
		syncListSearchUi(DELETE_TYPE_VALUES);
		savedViews.syncActiveSavedView();
	}

	// Filters apply to the loaded library, so changing them never refetches it.
	function refreshList() {
		syncFilterUi();
		renderCurrentItems();
	}

	/** Redraws the list without moving the row at the top of the screen. */
	function renderInPlace() {
		const row = window.scrollY
			? document.elementFromPoint(window.innerWidth / 2, 80)?.closest?.(".item")
			: null;
		const before = row?.getBoundingClientRect().top;
		renderCurrentItems();
		const after = row
			? dom.itemsList?.querySelector(`.item[data-id="${row.dataset.id}"]`)
			: null;
		if (after) window.scrollBy(0, after.getBoundingClientRect().top - before);
	}

	let loadSequence = 0;
	let lastLoadAt = 0;
	let lastBody = "";
	/** Quiet loads run in the background and only touch the page on changes. */
	async function loadItems({ quiet = false } = {}) {
		if (state.isUnauthorized) return;
		const sequence = ++loadSequence;
		const writesBefore = writeCount;

		const url = "/api/items";
		const progressSnapshot = captureProgressSnapshot();
		const status = document.getElementById("library-status");
		if (!quiet) status.textContent = "Loading your library…";
		const response = await fetch(url).catch(() => null);
		if (!response || (!response.ok && ![401, 403].includes(response.status))) {
			if (quiet) return;
			status.replaceChildren(
				document.createTextNode("Couldn't load your library. "),
			);
			const retry = document.createElement("button");
			retry.className = "header-link";
			retry.textContent = "Try again";
			retry.onclick = () => loadItems();
			status.append(retry);
			return;
		}
		if (handleAuthFailure(response)) {
			status.textContent = "";
			return;
		}
		let items;
		let body;
		try {
			body = await response.text();
			items = JSON.parse(body);
		} catch {
			if (quiet) return;
			status.textContent = "Couldn't load your library. Please try again.";
			return;
		}
		// A newer load started meanwhile; its response is fresher than this one.
		if (
			sequence !== loadSequence ||
			progressSnapshot.account !== (state.authUi.currentUser?.email || "guest")
		)
			return;
		// Something was saved while this was loading, so it may be out of date.
		if (quiet && writesBefore !== writeCount) return loadItems({ quiet });
		lastLoadAt = Date.now();
		status.textContent = "";
		if (quiet && body === lastBody) return;
		lastBody = body;
		items = mergePendingProgress(items, progressSnapshot);
		if (quiet) {
			// Keeping unchanged items lets their rows be reused.
			items = items.map((item) => {
				const known = state.itemsById.get(Number(item.id));
				return known && JSON.stringify(known) === JSON.stringify(item)
					? known
					: item;
			});
			state.itemsById = new Map(items.map((item) => [Number(item.id), item]));
			renderInPlace();
			void loadTags();
			return;
		}
		state.itemsById = new Map(items.map((item) => [Number(item.id), item]));
		syncFilterUi();
		renderCurrentItems();
		window.dispatchEvent(new Event("reading:library-loaded"));
	}

	// An installed app can sit in the background for days without reloading.
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState !== "visible" || !lastLoadAt) return;
		if (Date.now() - lastLoadAt >= RESUME_REFRESH_MS)
			void loadItems({ quiet: true });
	});

	async function loadTags() {
		if (state.isUnauthorized) return;

		const response = await fetch("/api/tags").catch(() => null);
		if (!response) return;
		if (handleAuthFailure(response)) return;
		if (!response.ok) return;

		const tags = await response.json();
		state.availableTags = tags
			.map((tag) =>
				String(tag?.name || "")
					.trim()
					.toLowerCase(),
			)
			.filter(Boolean);
		invalidateListDeleteFacets();
		renderer.renderTagOptions(tags, {
			selectedTags: state.selectedTags,
			excludedTags: state.excludedTags,
			onToggleTagState(tagName, nextState) {
				state.selectedTags = state.selectedTags.filter(
					(tag) => tag !== tagName,
				);
				state.excludedTags = state.excludedTags.filter(
					(tag) => tag !== tagName,
				);
				if (nextState === "include") state.selectedTags.push(tagName);
				if (nextState === "exclude") state.excludedTags.push(tagName);
				refreshList();
			},
		});
		filters.updateTagFilterDisplay();
		savedViews.syncActiveSavedView();
	}

	function initViewTabs() {
		dom.viewTabs.forEach((tab) => {
			tab.addEventListener("click", () => {
				const view = tab.dataset.view || "reading-list";
				showView(view);
				if (view === "notes") {
					app.loadAllHighlights?.();
				}
			});
		});
	}

	filters.initDropdowns();
	savedViews.initSavedViews();
	initListSearch({
		onChange: () => {
			renderCurrentItems();
			savedViews.syncActiveSavedView();
		},
		typeValues: DELETE_TYPE_VALUES,
	});
	initViewTabs();
	editing.initItemMenu();
	editing.initItemsList();
	editing.initEditModal();
	syncFilterUi();

	initListDelete({
		closeAllDropdowns: filters.closeAllDropdowns,
		loadItems,
		loadTags,
		typeValues: DELETE_TYPE_VALUES,
	});
	syncListSearchUi(DELETE_TYPE_VALUES);

	function listShortcutsBlocked() {
		if (dom.readerModal && dom.readerModal.style.display !== "none")
			return true;
		if (dom.noteModal && dom.noteModal.style.display !== "none") return true;
		if (dom.editModal && dom.editModal.style.display !== "none") return true;
		if (dom.addModal && dom.addModal.style.display !== "none") return true;
		if (dom.saveViewModal && dom.saveViewModal.style.display !== "none")
			return true;
		if (dom.accountModalOverlay && !dom.accountModalOverlay.hidden) return true;
		return false;
	}

	// j/k step through items; Enter opens the focused one.
	function moveItemFocus(step) {
		const titles = [...(dom.itemsList?.querySelectorAll(".item-title") || [])];
		if (titles.length === 0) return;
		const current = titles.indexOf(
			document.activeElement?.closest(".item")?.querySelector(".item-title"),
		);
		const next =
			current === -1
				? step > 0
					? 0
					: titles.length - 1
				: Math.min(titles.length - 1, Math.max(0, current + step));
		titles[next].focus();
		titles[next].scrollIntoView({ block: "nearest" });
	}

	document.addEventListener("keydown", (event) => {
		const key = event.key.toLowerCase();
		if (!["s", "a", "j", "k", "?"].includes(key)) return;
		if (shouldIgnoreKeyboardShortcut(event)) return;
		if (listShortcutsBlocked()) return;
		if (state.isUnauthorized) return;
		if ((key === "j" || key === "k") && dom.readingListView?.style.display)
			return;

		event.preventDefault();
		if (key === "?") {
			showToast(KEYBOARD_SHORTCUTS, { duration: 10000 });
			return;
		}
		showView("reading-list");
		if (key === "j" || key === "k") moveItemFocus(key === "j" ? 1 : -1);
		else if (key === "s") {
			dom.searchInput?.focus();
		} else {
			app.openAddModal?.("link");
		}
	});
}
