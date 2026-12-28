import { dom, state } from "./shared.js";
import {
	createEmptyState,
	createSvgIcon,
	formatDate,
	formatFullDate,
	getDomain,
	isMobilePwa,
	renderItemProgressMeta,
} from "./utils.js";

const STROKE_ICON_ATTRS = {
	viewBox: "0 0 24 24",
	fill: "none",
	stroke: "currentColor",
	"stroke-width": "2",
	"stroke-linecap": "round",
	"stroke-linejoin": "round",
};

// Enough rows to fill a tall screen; the rest follow in short idle batches so
// a large library never freezes the page.
const FIRST_ROWS = 40;
const BATCH_ROWS = 120;
const whenIdle = (callback) =>
	window.requestIdleCallback
		? window.requestIdleCallback(callback, { timeout: 200 })
		: setTimeout(callback, 0);

const iconPrototypes = new Map();

function cloneCachedIcon(key, factory) {
	let prototype = iconPrototypes.get(key);
	if (!prototype) {
		prototype = factory();
		iconPrototypes.set(key, prototype);
	}
	return prototype.cloneNode(true);
}

function getActionIcon(kind) {
	if (kind === "highlight") {
		return cloneCachedIcon("highlight", () =>
			createSvgIcon(
				{
					viewBox: "0 0 24 24",
					fill: "none",
					stroke: "currentColor",
					"stroke-width": "2",
					width: "12",
					height: "12",
				},
				[
					{ name: "path", attributes: { d: "M12 2L2 7l10 5 10-5-10-5z" } },
					{ name: "path", attributes: { d: "M2 17l10 5 10-5" } },
					{ name: "path", attributes: { d: "M2 12l10 5 10-5" } },
				],
			),
		);
	}
	if (kind === "check") {
		return cloneCachedIcon("check", () =>
			createSvgIcon(STROKE_ICON_ATTRS, [
				{ name: "path", attributes: { d: "M20 6L9 17l-5-5" } },
			]),
		);
	}
	if (kind === "delete") {
		return cloneCachedIcon("delete", () =>
			createSvgIcon(STROKE_ICON_ATTRS, [
				{ name: "path", attributes: { d: "M18 6L6 18M6 6l12 12" } },
			]),
		);
	}
	return cloneCachedIcon("more", () =>
		createSvgIcon(
			{
				viewBox: "0 0 24 24",
				fill: "currentColor",
			},
			[
				{ name: "circle", attributes: { cx: "5", cy: "12", r: "2" } },
				{ name: "circle", attributes: { cx: "12", cy: "12", r: "2" } },
				{ name: "circle", attributes: { cx: "19", cy: "12", r: "2" } },
			],
		),
	);
}

function createItemActionButton({ action, className, title, icon }) {
	const button = document.createElement("button");
	button.type = "button";
	button.className = className;
	button.dataset.action = action;
	button.title = title;
	button.appendChild(icon);
	return button;
}

function buildThumbPlaceholder(type) {
	const key = `thumb:${type}`;
	const icon = cloneCachedIcon(key, () =>
		createSvgIcon(
			STROKE_ICON_ATTRS,
			type === "video"
				? [
						{
							name: "rect",
							attributes: {
								x: "3",
								y: "6",
								width: "13",
								height: "12",
								rx: "2",
							},
						},
						{ name: "path", attributes: { d: "M16 10l5-3v10l-5-3z" } },
					]
				: type === "podcast"
					? [
							{ name: "path", attributes: { d: "M12 18v3" } },
							{
								name: "path",
								attributes: { d: "M8 11a4 4 0 118 0 4 4 0 01-8 0z" },
							},
							{ name: "path", attributes: { d: "M5 9a7 7 0 0114 0" } },
							{ name: "path", attributes: { d: "M2 9a10 10 0 0120 0" } },
						]
					: type === "pdf"
						? [
								{
									name: "path",
									attributes: {
										d: "M14 2H7a2 2 0 00-2 2v16a2 2 0 002 2h10a2 2 0 002-2V7z",
									},
								},
								{ name: "path", attributes: { d: "M14 2v5h5" } },
							]
						: type === "ebook"
							? [
									{
										name: "path",
										attributes: { d: "M4 19.5A2.5 2.5 0 016.5 17H20" },
									},
									{
										name: "path",
										attributes: {
											d: "M6.5 2H20v20H6.5A2.5 2.5 0 014 19.5v-15A2.5 2.5 0 016.5 2z",
										},
									},
								]
							: [
									{
										name: "path",
										attributes: {
											d: "M14 2H7a2 2 0 00-2 2v16a2 2 0 002 2h10a2 2 0 002-2V7z",
										},
									},
									{ name: "path", attributes: { d: "M14 2v5h5" } },
									{ name: "path", attributes: { d: "M9 13h6" } },
									{ name: "path", attributes: { d: "M9 17h6" } },
								],
		),
	);

	const span = document.createElement("span");
	span.className = `item-thumb-fallback type-${type}`;
	span.setAttribute("aria-hidden", "true");
	span.appendChild(icon);
	return span;
}

function buildThumbContent(type, url, previewImage) {
	if (!URL.canParse(url)) return buildThumbPlaceholder(type);

	const img = document.createElement("img");
	img.loading = "lazy";
	img.decoding = "async";
	img.alt = "";
	img.setAttribute("aria-hidden", "true");

	const showSiteIcon = () => {
		img.className = "item-thumb is-icon";
		img.onerror = () => img.replaceWith(buildThumbPlaceholder(type));
		img.src = `/api/image?size=thumb&url=${encodeURIComponent(`${new URL(url).origin}/favicon.ico`)}`;
	};
	if (URL.canParse(previewImage || "")) {
		img.className = "item-thumb is-preview";
		img.onerror = showSiteIcon;
		img.src = `/api/image?size=thumb&url=${encodeURIComponent(previewImage)}`;
	} else {
		showSiteIcon();
	}
	return img;
}

export function createListRenderer({ onToggleInclude, onToggleExclude }) {
	// Checked once per render rather than once per item.
	let useNewLayout = true;
	let renderedDay = "";
	let nodeCache = new WeakMap();

	dom.itemsList?.addEventListener("click", (event) => {
		const button = event.target.closest("[data-filter-type]");
		if (!button || !dom.itemsList?.contains(button)) return;
		event.stopPropagation();
		const filterType = button.dataset.filterType;
		const filterValue = button.dataset.filterValue || "";
		if (!filterType || !filterValue) return;
		if (event.shiftKey) onToggleExclude(filterType, filterValue);
		else onToggleInclude(filterType, filterValue);
	});

	function createItemElement(item) {
		const article = document.createElement("article");
		article.className = item.is_read ? "item read" : "item";
		article.dataset.id = String(item.id);

		const content = document.createElement("div");
		content.className = "item-content";

		const left = document.createElement("div");
		left.className = "item-col-left";

		const type = document.createElement("span");
		type.className = `item-type type-${item.type}`;
		type.textContent = item.type;

		const date = document.createElement("span");
		date.className = "item-date";
		date.textContent = formatDate(item.created_at);
		const fullDate = formatFullDate(item.created_at);
		if (fullDate) date.title = `Saved ${fullDate}`;

		left.append(type, date);

		const progress = renderItemProgressMeta(item);

		const right = document.createElement("div");
		right.className = "item-col-right";

		const title = document.createElement("button");
		title.type = "button";
		title.className = "item-title";
		title.dataset.action = "open-reader";
		title.textContent = item.title || item.url;

		const meta = document.createElement("div");
		meta.className = "item-meta";

		const domainValue = getDomain(item.url);
		const domain = document.createElement("button");
		domain.type = "button";
		domain.className = "item-domain item-filter-btn";
		domain.dataset.filterType = "domain";
		domain.dataset.filterValue = domainValue;
		domain.textContent = domainValue;
		domain.title = "Filter by domain · Shift+click to exclude";
		meta.appendChild(domain);

		if (
			item.type === "article" &&
			Number.isInteger(item.reading_time_minutes) &&
			item.reading_time_minutes > 0
		) {
			const readingTime = document.createElement("span");
			readingTime.className = "item-author";
			readingTime.textContent = `${item.reading_time_minutes} min read`;
			meta.appendChild(readingTime);
		}

		if (item.author) {
			const author = document.createElement("button");
			author.type = "button";
			author.className = "item-author item-filter-btn";
			author.dataset.filterType = "author";
			author.dataset.filterValue = item.author;
			author.textContent = item.author;
			author.title = "Filter by author · Shift+click to exclude";
			meta.appendChild(author);
		}

		if (item.highlight_count) {
			const highlights = document.createElement("span");
			highlights.className = "item-has-highlights";
			highlights.title = `${item.highlight_count} highlight${item.highlight_count > 1 ? "s" : ""}`;
			highlights.append(
				getActionIcon("highlight"),
				document.createTextNode(` ${item.highlight_count}`),
			);
			meta.appendChild(highlights);
		}

		if (Array.isArray(item.tags)) {
			for (const tag of item.tags) {
				const tagButton = document.createElement("button");
				tagButton.type = "button";
				tagButton.className = "item-tag";
				tagButton.dataset.action = "filter-tag";
				tagButton.dataset.tag = tag;
				tagButton.textContent = `#${tag}`;
				meta.appendChild(tagButton);
			}
		}

		right.append(title, meta);
		content.append(left, right);

		const actions = document.createElement("div");
		actions.className = "item-actions";

		const actionRow = document.createElement("div");
		actionRow.className = "item-actions-row";

		actionRow.append(
			createItemActionButton({
				action: "toggle-read",
				className: item.is_read ? "btn-action is-read" : "btn-action",
				title: item.is_read ? "Mark unread" : "Mark read",
				icon: getActionIcon("check"),
			}),
			createItemActionButton({
				action: "delete-item",
				className: "btn-action btn-delete",
				title: "Delete",
				icon: getActionIcon("delete"),
			}),
		);

		const moreButton = createItemActionButton({
			action: "open-menu",
			className: "btn-more",
			title: "More options",
			icon: getActionIcon("more"),
		});

		actions.append(actionRow, moreButton);

		if (useNewLayout) {
			article.classList.add("has-thumb");
			const thumbCol = document.createElement("div");
			thumbCol.className = "item-thumb-col";
			thumbCol.appendChild(
				buildThumbContent(item.type, item.url || "", item.preview_image || ""),
			);
			content.prepend(thumbCol);
		}
		if (progress) content.appendChild(progress);

		article.append(content, actions);
		return article;
	}

	function getOrCreateItemElement(item) {
		let element = nodeCache.get(item);
		if (!element) {
			element = createItemElement(item);
			nodeCache.set(item, element);
		}
		return element;
	}

	/** Drops cached rows when the layout changes or "Today" becomes "Yesterday". */
	function syncLayout() {
		const nextLayout = !isMobilePwa();
		const today = new Date().toDateString();
		if (nextLayout === useNewLayout && today === renderedDay) return;
		useNewLayout = nextLayout;
		renderedDay = today;
		nodeCache = new WeakMap();
	}

	function invalidateItem(item) {
		if (item && typeof item === "object") {
			nodeCache.delete(item);
		}
	}

	function renderItems(items, { empty = false } = {}) {
		if (!dom.itemsList) return;

		if (items.length === 0) {
			dom.itemsList.replaceChildren(
				createEmptyState(
					empty ? "Your reading space is ready" : "No matches",
					empty
						? "Use Add to save your first link, PDF or EPUB."
						: "Try another search or clear your filters.",
				),
			);
			const action = document.createElement("button");
			action.type = "button";
			action.className = "btn-secondary";
			action.textContent = empty ? "Add a link" : "Clear filters";
			action.addEventListener("click", () =>
				window.dispatchEvent(
					new Event(empty ? "reading:add" : "reading:clear-filters"),
				),
			);
			dom.itemsList.firstElementChild?.append(action);
			return;
		}

		syncLayout();

		const buildRows = (rows) => {
			const fragment = document.createDocumentFragment();
			for (const item of rows)
				fragment.appendChild(getOrCreateItemElement(item));
			return fragment;
		};
		// Away from the top, a briefly shorter list would move the page.
		const atTop =
			!window.scrollY && document.body.dataset.readerScrollLocked !== "1";
		if (!atTop || items.length <= FIRST_ROWS + BATCH_ROWS) {
			dom.itemsList.replaceChildren(buildRows(items));
			return;
		}

		// Whatever replaces the list next also removes this marker, which stops
		// the remaining batches.
		const marker = document.createComment("more items");
		dom.itemsList.replaceChildren(
			buildRows(items.slice(0, FIRST_ROWS)),
			marker,
		);
		let next = FIRST_ROWS;
		const addBatch = () => {
			if (marker.parentNode !== dom.itemsList) return;
			const batch = items
				.slice(next, next + BATCH_ROWS)
				.filter((item) => state.itemsById.get(Number(item.id)) === item);
			marker.before(buildRows(batch));
			next += BATCH_ROWS;
			if (next < items.length) whenIdle(addBatch);
			else marker.remove();
		};
		whenIdle(addBatch);
	}

	function updateItem(item) {
		const existing = dom.itemsList?.querySelector(
			`.item[data-id="${Number(item.id)}"]`,
		);
		if (!existing) {
			invalidateItem(item);
			return;
		}
		syncLayout();
		const focusedAction = existing.contains(document.activeElement)
			? document.activeElement.dataset?.action
			: null;
		const next = createItemElement(item);
		nodeCache.set(item, next);
		existing.replaceWith(next);
		// Keep keyboard focus on the same control after the row is rebuilt.
		if (focusedAction)
			next.querySelector(`[data-action="${focusedAction}"]`)?.focus();
	}

	function renderTagOptions(
		tags,
		{ selectedTags, excludedTags, onToggleTagState },
	) {
		if (!dom.tagOptions) return;

		if (tags.length === 0) {
			const empty = document.createElement("div");
			empty.className = "dropdown-empty";
			empty.textContent = "No tags yet";
			dom.tagOptions.replaceChildren(empty);
			return;
		}

		const options = tags.map((tag) => {
			const label = document.createElement("label");
			label.className = "dropdown-option";
			label.dataset.value = tag.name;

			const indicator = document.createElement("span");
			indicator.className = "tag-state-indicator";
			indicator.dataset.state = excludedTags.includes(tag.name)
				? "exclude"
				: selectedTags.includes(tag.name)
					? "include"
					: "off";

			const count = document.createElement("span");
			count.className = "option-count";
			count.textContent = String(tag.count);

			label.append(indicator, document.createTextNode(`${tag.name} `), count);
			label.addEventListener("click", (event) => {
				event.preventDefault();
				const nextStates = {
					off: "include",
					include: "exclude",
					exclude: "off",
				};
				const nextState = nextStates[indicator.dataset.state] ?? "off";
				indicator.dataset.state = nextState;
				onToggleTagState(tag.name, nextState);
			});

			return label;
		});

		dom.tagOptions.replaceChildren(...options);
	}

	return {
		invalidateItem,
		renderItems,
		updateItem,
		renderTagOptions,
	};
}
