export function renderIndexMain() {
	return `
    <div class="container">
      <header>
        <h1>Reading List</h1>
        <div class="header-actions">
          <div class="add-entry" id="add-entry">
            <button type="button" class="import-btn add-menu-button" id="add-menu-button" aria-expanded="false" aria-haspopup="menu" aria-keyshortcuts="A" title="Add (A)">Add ▾</button>
            <div class="dropdown-menu add-menu" id="add-menu" hidden>
              <button type="button" class="dropdown-option add-menu-option" data-add-type="link">Add link</button>
              <button type="button" class="dropdown-option add-menu-option" data-add-type="file">Add PDF / EPUB</button>
              <button type="button" class="dropdown-option add-menu-option" data-add-type="rss">Add RSS feed</button>
            </div>
          </div>
          <div class="account-entry" id="account-entry">
            <button type="button" class="account-icon-btn" id="account-button" aria-expanded="false" aria-haspopup="dialog" aria-controls="account-modal" title="Account" aria-label="Account">
              <svg class="account-icon-guest" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle>
              </svg>
            </button>
          </div>
          <input type="file" id="import-file" accept=".csv,text/csv" hidden />
          <button type="button" class="theme-toggle" id="theme-toggle" aria-label="Theme" title="Theme: Device"><span class="theme-symbol theme-symbol-system" aria-hidden="true">◐</span><span class="theme-symbol theme-symbol-dark" aria-hidden="true">☾</span><span class="theme-symbol theme-symbol-light" aria-hidden="true">☼</span></button>
        </div>
      </header>

      <nav class="view-tabs">
        <button type="button" class="view-tab active" data-view="reading-list" aria-pressed="true">Reading List</button>
        <button type="button" class="view-tab" data-view="notes" aria-pressed="false">Notes & Highlights</button>
      </nav>

      <div id="reading-list-view">
        <section class="search-section">
          <div class="search-shell" id="search-shell">
            <div class="search-token-list" id="search-token-list"></div>
            <input type="text" id="search-input" class="search-input" placeholder="Search titles, authors or websites…" aria-label="Search your library" autocomplete="off" autocapitalize="none" enterkeyhint="search" aria-keyshortcuts="S" title="Search (S)" />
            <button type="button" class="search-action-btn" id="save-view-open">Save view</button>
            <div class="search-suggestions" id="search-suggestions" aria-live="polite"></div>
          </div>
        </section>

        <nav class="reading-status" aria-label="Reading status"><button type="button" data-status="unread" aria-pressed="false">Unread</button><button type="button" data-status="in-progress" aria-pressed="false">In progress</button><button type="button" data-status="all" aria-pressed="true">All</button></nav><p id="library-status" role="status" aria-live="polite"></p><p id="library-count" class="library-count" hidden></p>
        <section class="filters">
          <div class="filters-row">
            <div class="filter-dropdown" id="type-dropdown">
              <button type="button" class="filter-btn" id="type-filter-btn"><span class="filter-label">Type</span><span class="filter-value" id="type-filter-value">All</span><span class="filter-arrow">▾</span></button>
              <div class="dropdown-menu" id="type-menu">
                <div class="dropdown-search"><input type="text" placeholder="Search..." id="type-search" autocomplete="off" /></div>
                <div class="dropdown-options" id="type-options">
                  <label class="dropdown-option" data-value="article"><input type="checkbox" value="article" />Article</label>
                  <label class="dropdown-option" data-value="video"><input type="checkbox" value="video" />Video</label>
                  <label class="dropdown-option" data-value="pdf"><input type="checkbox" value="pdf" />PDF</label>
                  <label class="dropdown-option" data-value="ebook"><input type="checkbox" value="ebook" />Ebook</label>
                  <label class="dropdown-option" data-value="podcast"><input type="checkbox" value="podcast" />Podcast</label>
                </div>
                <div class="dropdown-actions"><button type="button" class="dropdown-clear" id="type-clear">Clear</button></div>
              </div>
            </div>

            <div class="filter-dropdown" id="tag-dropdown">
              <button type="button" class="filter-btn" id="tag-filter-btn"><span class="filter-label">Tags</span><span class="filter-value" id="tag-filter-value">All</span><span class="filter-arrow">▾</span></button>
              <div class="dropdown-menu" id="tag-menu">
                <div class="dropdown-search"><input type="text" placeholder="Search tags..." id="tag-search" autocomplete="off" /></div>
                <div class="dropdown-options" id="tag-options"></div>
                <div class="dropdown-actions"><button type="button" class="dropdown-clear" id="tag-clear">Clear</button></div>
              </div>
            </div>

            <div class="filter-dropdown" id="views-dropdown">
              <button type="button" class="filter-btn" id="views-filter-btn"><span class="filter-label">Views</span><span class="filter-value" id="views-filter-value">None</span><span class="filter-arrow">▾</span></button>
              <div class="dropdown-menu views-menu" id="views-menu"><div class="dropdown-options views-options" id="views-options"></div></div>
            </div>

            <div class="filter-dropdown" id="delete-dropdown" hidden>
              <button type="button" class="filter-btn delete-filter-btn" id="delete-filter-btn"><span class="filter-label">Delete all</span><span class="filter-arrow">▾</span></button>
              <div class="dropdown-menu delete-menu" id="delete-menu">
                <div class="delete-dropdown-heading">Match</div>
                <div class="dropdown-options delete-by-options" id="delete-by-options">
                  <button type="button" class="dropdown-option delete-choice-option" data-delete-by="tag">Tag</button>
                  <button type="button" class="dropdown-option delete-choice-option" data-delete-by="author">Author</button>
                  <button type="button" class="dropdown-option delete-choice-option" data-delete-by="domain">Website</button>
                  <button type="button" class="dropdown-option delete-choice-option" data-delete-by="type">Type</button>
                </div>
                <div class="delete-dropdown-heading">Value</div>
                <div class="dropdown-search delete-dropdown-search"><input type="text" id="delete-value-text" list="delete-value-suggestions" autocomplete="off" /></div>
                <div class="dropdown-options delete-value-options" id="delete-value-options"></div>
                <div class="dropdown-actions delete-dropdown-actions">
                  <button type="button" class="dropdown-clear" id="delete-clear">Clear</button>
                  <button type="button" class="btn-danger delete-confirm-btn" id="delete-confirm">Delete</button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <div class="filter-chips" id="filter-chips" style="display:none"></div>
        <section class="items-list" id="items-list"></section>
      </div>

      <div id="notes-view" style="display: none">
        <section class="notes-list" id="notes-list">
          <div class="empty-state"><p>No highlights yet</p><p class="empty-hint">Select text while reading to save highlights and notes</p></div>
        </section>
      </div>
    </div>`;
}
