import { clearDraft, saveDraft } from "./drafts.js";
import { showToast } from "./toast.js";
import { createReaderHighlightUi } from "./reader-highlight-ui.js";
import {
	dom,
	handleAuthFailure,
	showUnauthorizedState,
	state,
} from "./shared.js";
import { createEmptyState } from "./utils.js";

export function initReaderHighlights(app) {
	const highlightUi = createReaderHighlightUi();

	/** Keeps the highlight badge in the library in step with the reader. */
	function setHighlightCount(itemId, count) {
		const item = state.itemsById.get(Number(itemId));
		if (!item || (item.highlight_count || 0) === count) return;
		item.highlight_count = count;
		app.refreshReaderItem?.(item.id);
	}

	async function loadHighlights(itemId) {
		const response = await fetch(`/api/items/${itemId}/highlights`).catch(
			() => null,
		);
		if (response && handleAuthFailure(response)) {
			state.currentHighlights = [];
			highlightUi.renderSidebarHighlights();
			return;
		}

		const highlights = response?.ok ? await response.json() : [];
		// Ignore a slow response for an item that is no longer open.
		if (String(state.currentReaderId) !== String(itemId)) return;
		state.currentHighlights = highlights;
		if (response?.ok) setHighlightCount(itemId, highlights.length);
		else showToast("Couldn't load your highlights.", { type: "error" });
		highlightUi.renderSidebarHighlights();
	}

	async function loadAllHighlights() {
		const response = await fetch("/api/highlights").catch(() => null);
		if (response && handleAuthFailure(response)) {
			state.allHighlights = [];
			return;
		}
		if (!response?.ok) {
			state.allHighlights = [];
			dom.notesList?.replaceChildren(
				createEmptyState("Failed to load highlights"),
			);
			return;
		}

		state.allHighlights = await response.json();
		highlightUi.renderAllHighlights(state.allHighlights);
	}

	async function deleteHighlight(highlightId) {
		const response = await fetch(`/api/highlights/${highlightId}`, {
			method: "DELETE",
		}).catch(() => null);
		if (response && handleAuthFailure(response)) return false;
		return Boolean(response?.ok);
	}

	dom.sidebarHighlights?.addEventListener("click", async (event) => {
		const actionEl = event.target.closest("[data-action]");
		if (!actionEl) return;

		const highlightId = Number(actionEl.dataset.id);
		if (!highlightId) return;

		const highlight = state.currentHighlights.find(
			(item) => item.id === highlightId,
		);
		if (!highlight) return;

		if (actionEl.dataset.action === "edit-highlight") {
			highlightUi.scrollToHighlight(highlightId);
			highlightUi.openNoteModal(
				highlight.selected_text,
				highlight.note || "",
				highlightId,
			);
			return;
		}

		if (actionEl.dataset.action === "delete-highlight") {
			if (!confirm("Delete this highlight?")) return;
			if (await deleteHighlight(highlightId)) {
				await loadHighlights(state.currentReaderId);
				highlightUi.scheduleApplyHighlightsToDocument();
				loadAllHighlights();
			}
		}
	});

	dom.popupHighlightBtn?.addEventListener("click", () => {
		if (!state.pendingSelectionText) return;
		highlightUi.openNoteModal(state.pendingSelectionText);
		highlightUi.hideSelectionPopup();
	});

	dom.noteModalClose?.addEventListener("click", highlightUi.closeNoteModal);
	dom.noteModalCancel?.addEventListener("click", highlightUi.closeNoteModal);
	dom.noteModal?.addEventListener("click", (event) => {
		if (event.target === dom.noteModal) highlightUi.closeNoteModal();
	});

	dom.noteModalSave?.addEventListener("click", async () => {
		if (state.isUnauthorized) {
			highlightUi.closeNoteModal();
			showUnauthorizedState(state.authMessage);
			return;
		}
		const editingHighlightId = state.editingHighlightId;
		if (
			!editingHighlightId &&
			(!state.currentReaderId || !state.pendingSelectionText)
		)
			return;

		const response = await fetch(
			editingHighlightId
				? `/api/highlights/${editingHighlightId}`
				: `/api/items/${state.currentReaderId}/highlights`,
			{
				method: editingHighlightId ? "PATCH" : "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(
					editingHighlightId
						? { note: dom.noteModalText?.value.trim() || "" }
						: {
								selected_text: state.pendingSelectionText,
								note: dom.noteModalText?.value.trim() || "",
							},
				),
			},
		).catch(() => null);
		if (response && handleAuthFailure(response)) return;
		if (!response?.ok) {
			await saveDraft();
			showToast("Couldn't save your note. Your draft is kept on this device.", {
				type: "error",
			});
			return;
		}
		void clearDraft();

		highlightUi.closeNoteModal();
		if (!editingHighlightId) {
			highlightUi.clearIframeSelection();
			highlightUi.hideSelectionPopup();
		}
		if (state.currentReaderId) {
			await loadHighlights(state.currentReaderId);
			highlightUi.scheduleApplyHighlightsToDocument();
		}
		if (dom.notesView?.style.display !== "none") {
			loadAllHighlights();
		}
	});

	dom.notesList?.addEventListener("click", async (event) => {
		const actionEl = event.target.closest("[data-action]");
		if (!actionEl) return;

		const highlightId = Number(actionEl.dataset.id);
		if (actionEl.dataset.action === "open-highlight-reader") {
			event.preventDefault();
			app.openReader?.(
				Number(actionEl.dataset.itemId),
				actionEl.dataset.itemUrl || "",
				actionEl.dataset.itemTitle || "",
				actionEl.dataset.itemType || "article",
			);
			return;
		}

		if (actionEl.dataset.action === "open-at-highlight") {
			event.preventDefault();
			state.pendingScrollHighlightId = highlightId;
			app.openReader?.(
				Number(actionEl.dataset.itemId),
				actionEl.dataset.itemUrl || "",
				actionEl.dataset.itemTitle || "",
				actionEl.dataset.itemType || "article",
			);
			return;
		}

		if (!highlightId) return;
		const highlight = state.allHighlights.find(
			(item) => item.id === highlightId,
		);
		if (!highlight) return;

		if (actionEl.dataset.action === "edit-highlight-list") {
			highlightUi.openNoteModal(
				highlight.selected_text,
				highlight.note || "",
				highlightId,
			);
			return;
		}

		if (actionEl.dataset.action === "delete-highlight-list") {
			if (!confirm("Delete this highlight?")) return;
			if (await deleteHighlight(highlightId)) {
				if (state.currentReaderId === highlight.item_id) {
					await loadHighlights(highlight.item_id);
					highlightUi.scheduleApplyHighlightsToDocument();
				} else {
					const saved = state.itemsById.get(highlight.item_id);
					if (saved)
						setHighlightCount(saved.id, Math.max(0, saved.highlight_count - 1));
				}
				loadAllHighlights();
			}
		}
	});

	return {
		closeNoteModal: highlightUi.closeNoteModal,
		hideSelectionPopup: highlightUi.hideSelectionPopup,
		loadAllHighlights,
		loadHighlights,
		scheduleApplyHighlightsToDocument:
			highlightUi.scheduleApplyHighlightsToDocument,
		setupIframeSelectionListener: highlightUi.setupIframeSelectionListener,
		stopMobileSelectionPoll: highlightUi.stopMobileSelectionPoll,
	};
}
