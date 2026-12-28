import { showToast } from "./toast.js";
import {
	dom,
	handleAuthFailure,
	showUnauthorizedState,
	state,
} from "./shared.js";
import {
	getAuthorizedItemUrl,
	renderTagPills,
	setupTagInput,
} from "./utils.js";

export function createListEditing({ app, loadItems, loadTags, filterByTag }) {
	async function fetchItemMetadata(url) {
		if (!url || !URL.canParse(url)) return null;

		const response = await fetch(
			`/api/fetch-meta?url=${encodeURIComponent(url)}`,
		).catch(() => null);
		if (!response?.ok) return null;

		return response.json().catch(() => null);
	}

	function openItemMenu(button, id, url) {
		if (!dom.itemDropdownMenu) return;

		state.currentDropdownItemId = id;
		state.currentDropdownItemUrl = url;

		const rect = button.getBoundingClientRect();
		dom.itemDropdownMenu.style.left = `${Math.max(8, rect.right - 160)}px`;
		dom.itemDropdownMenu.style.display = "block";
		// Open upwards when the row sits near the bottom of the screen.
		const menuHeight = dom.itemDropdownMenu.offsetHeight;
		const below = rect.bottom + 4;
		dom.itemDropdownMenu.style.top = `${
			below + menuHeight > window.innerHeight && rect.top - menuHeight - 4 > 0
				? rect.top - menuHeight - 4
				: below
		}px`;

		document.querySelectorAll(".btn-more").forEach((node) => {
			node.classList.remove("active");
		});
		button.classList.add("active");
	}

	function closeItemMenu() {
		if (!dom.itemDropdownMenu) return;

		dom.itemDropdownMenu.style.display = "none";
		state.currentDropdownItemId = null;
		state.currentDropdownItemUrl = null;
		document.querySelectorAll(".btn-more").forEach((node) => {
			node.classList.remove("active");
		});
	}

	const savingRead = new Set();

	async function toggleRead(id, currentStatus) {
		if (state.isUnauthorized || savingRead.has(id)) return;

		// Update the row in place, before the server answers, so the tap feels
		// instant and the list keeps its scroll and focus.
		const show = (isRead) => {
			const item = state.itemsById.get(Number(id));
			if (!item) return;
			item.is_read = isRead ? 1 : 0;
			app.refreshReaderItem?.(id);
		};
		show(!currentStatus);
		savingRead.add(id);

		const response = await fetch(`/api/items/${id}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ is_read: !currentStatus }),
		}).catch(() => null);
		savingRead.delete(id);
		if (!response?.ok) show(currentStatus);
		if (response && handleAuthFailure(response)) return;
		if (!response?.ok) {
			showToast("Couldn't update this item. Please try again.", {
				type: "error",
			});
		}
	}

	async function deleteItem(id) {
		if (state.isUnauthorized) return;
		if (!confirm("Delete this item?")) return;

		const response = await fetch(`/api/items/${id}`, {
			method: "DELETE",
		}).catch(() => null);
		if (response && handleAuthFailure(response)) return;
		if (!response?.ok) {
			showToast("Couldn't delete this item. Please try again.", {
				type: "error",
			});
			return;
		}

		state.itemsById.delete(Number(id));
		app.refreshList?.();
		loadTags();
	}

	async function openEditModal(id, options = {}) {
		if (state.isUnauthorized) return;

		if (!dom.editModal) return;
		// The loaded library already has every field, so open without a round trip.
		let item = state.itemsById.get(Number(id));
		if (!item) {
			const response = await fetch(`/api/items/${id}`).catch(() => null);
			if (!response) return;
			if (handleAuthFailure(response)) return;
			if (!response.ok) return;
			item = await response.json();
		}

		if (dom.editIdInput) dom.editIdInput.value = item.id;
		if (dom.editUrlInput) dom.editUrlInput.value = item.url;
		if (dom.editTitleInput) dom.editTitleInput.value = item.title || "";
		if (dom.editAuthorInput) dom.editAuthorInput.value = item.author || "";
		if (dom.editTypeSelect) dom.editTypeSelect.value = item.type;
		if (dom.editForm) dom.editForm.dataset.originalUrl = item.url || "";

		state.editTags.length = 0;
		if (Array.isArray(item.tags)) {
			state.editTags.push(...item.tags);
		}
		renderTagPills(state.editTags, dom.editTagsContainer, dom.editTagInput);
		dom.editModal.style.display = "flex";
		window.requestAnimationFrame(() => {
			(options.focusTagInput ? dom.editTagInput : dom.editTitleInput)?.focus();
		});
	}

	function closeEditModal() {
		if (!dom.editModal || !dom.editForm) return;

		const id = Number(dom.editIdInput?.value);
		dom.editModal.style.display = "none";
		dom.editForm.reset();
		state.editTags.length = 0;
		renderTagPills(state.editTags, dom.editTagsContainer, dom.editTagInput);
		// The menu entry that opened the dialog is gone; return to the item's menu button.
		window.requestAnimationFrame(() => {
			if (document.activeElement && document.activeElement !== document.body)
				return;
			dom.itemsList?.querySelector(`.item[data-id="${id}"] .btn-more`)?.focus();
		});
	}

	function initItemMenu() {
		dom.dropdownEdit?.addEventListener("click", () => {
			if (state.currentDropdownItemId) {
				openEditModal(state.currentDropdownItemId);
			}
			closeItemMenu();
		});

		dom.dropdownOpenUrl?.addEventListener("click", () => {
			if (state.currentDropdownItemUrl) {
				const safeUrl = getAuthorizedItemUrl(state.currentDropdownItemUrl);
				if (safeUrl) {
					window.open(safeUrl, "_blank", "noopener");
				}
			}
			closeItemMenu();
		});

		dom.dropdownDelete?.addEventListener("click", () => {
			const id = state.currentDropdownItemId;
			closeItemMenu();
			if (id) deleteItem(id);
		});

		document.addEventListener("click", (event) => {
			if (
				!event.target.closest(".item-dropdown-menu") &&
				!event.target.closest(".btn-more")
			) {
				closeItemMenu();
			}
		});
		// The menu is fixed-position, so it would drift away from its row.
		window.addEventListener(
			"scroll",
			() => {
				if (state.currentDropdownItemId) closeItemMenu();
			},
			{ passive: true },
		);
	}

	function initItemsList() {
		dom.itemsList?.addEventListener("click", (event) => {
			const actionEl = event.target.closest("[data-action]");
			if (!actionEl) return;

			const itemEl = actionEl.closest(".item");
			const itemId = Number(itemEl?.dataset.id);
			const item = state.itemsById.get(itemId);
			if (!item) return;

			const action = actionEl.dataset.action;
			if (action === "open-reader") {
				app.openReader?.(item.id, item.url, item.title || item.url, item.type);
				return;
			}

			if (action === "filter-tag") {
				filterByTag(actionEl.dataset.tag || "");
				return;
			}

			if (action === "toggle-read") {
				toggleRead(item.id, item.is_read);
				return;
			}

			if (action === "delete-item") {
				deleteItem(item.id);
				return;
			}

			if (action === "open-menu") {
				event.stopPropagation();
				openItemMenu(actionEl, item.id, item.url);
			}
		});
	}

	function initEditModal() {
		setupTagInput(dom.editTagInput, state.editTags, dom.editTagsContainer);
		renderTagPills(state.editTags, dom.editTagsContainer, dom.editTagInput);

		dom.modalClose?.addEventListener("click", closeEditModal);
		dom.modalCancel?.addEventListener("click", closeEditModal);
		dom.editModal?.addEventListener("click", (event) => {
			if (event.target === dom.editModal) closeEditModal();
		});

		dom.editForm?.addEventListener("submit", async (event) => {
			event.preventDefault();
			if (state.isUnauthorized) {
				showUnauthorizedState(state.authMessage);
				return;
			}

			const saveButton = dom.editForm.querySelector('[type="submit"]');
			if (saveButton?.disabled) return;
			if (saveButton) saveButton.disabled = true;
			try {
				await saveEdit();
			} finally {
				if (saveButton) saveButton.disabled = false;
			}
		});
	}

	async function saveEdit() {
		const payload = {
			url: dom.editUrlInput?.value.trim() || "",
			title: dom.editTitleInput?.value.trim() || "",
			author: dom.editAuthorInput?.value.trim() || "",
			type: dom.editTypeSelect?.value || "article",
			preview_image: "",
			reading_time_minutes: null,
			tags: state.editTags,
		};
		const originalUrl = dom.editForm?.dataset.originalUrl || "";
		if (payload.url === originalUrl) {
			const currentItem = state.itemsById.get(Number(dom.editIdInput?.value));
			payload.preview_image = currentItem?.preview_image || "";
			payload.reading_time_minutes = currentItem?.reading_time_minutes ?? null;
		} else {
			const meta = await fetchItemMetadata(payload.url);
			payload.preview_image = String(meta?.image || "").trim();
			payload.reading_time_minutes = Number.isInteger(
				meta?.reading_time_minutes,
			)
				? Number(meta.reading_time_minutes)
				: null;
		}

		const response = await fetch(`/api/items/${dom.editIdInput?.value}`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		}).catch(() => null);
		if (response && handleAuthFailure(response)) return;
		if (!response?.ok) {
			showToast("Couldn't save your changes. Please try again.", {
				type: "error",
			});
			return;
		}

		const id = Number(dom.editIdInput?.value);
		if (Number(state.currentReaderId) === id) {
			const nextTitle = payload.title || payload.url;
			if (dom.readerTitle) dom.readerTitle.textContent = nextTitle;
			document.title = nextTitle
				? `${nextTitle} · Reading List`
				: "Reading List";
		}
		closeEditModal();
		loadItems();
		loadTags();
	}

	return {
		closeEditModal,
		closeItemMenu,
		initEditModal,
		initItemMenu,
		initItemsList,
		openEditModal,
	};
}
