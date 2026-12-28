// Asks for the library while the app code is still downloading. The app picks
// these responses up in network.js.
const EARLY_REQUESTS = `<script>
        window.earlyResponses = {};
        for (const path of ["/api/auth/info", "/api/items", "/api/tags", "/api/preferences/saved-views"]) {
          earlyResponses[path] = fetch(path, { headers: { "X-Requested-With": "XMLHttpRequest" }, credentials: "same-origin" });
          earlyResponses[path].catch(() => {});
        }
      </script>`;

// Picks dark or light before the first paint. The app code that also does this
// arrives later, so dark-mode readers would see a light flash on every launch.
// Runs after EARLY_REQUESTS: reading storage first would delay those.
const EARLY_THEME = `<script>
        try {
          const mode = localStorage.getItem("theme");
          if (mode === "dark" || (mode !== "light" && matchMedia("(prefers-color-scheme: dark)").matches)) {
            document.documentElement.classList.add("dark");
            document.documentElement.style.colorScheme = "dark";
          } else document.querySelector('meta[name="theme-color"]').content = "#eef1f4";
        } catch {}
      </script>`;

export function renderIndexHead() {
	return `
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
      <meta name="description" content="Personal reading list manager" />
      <meta name="theme-color" content="#111111" />
      <meta name="apple-mobile-web-app-capable" content="yes" />
      <meta name="apple-mobile-web-app-title" content="Reading List" />
      <meta name="apple-mobile-web-app-status-bar-style" content="default" />
      <meta name="mobile-web-app-capable" content="yes" />
      <title>Reading List</title>
      <link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />
      <link rel="apple-touch-icon" href="/static/icon-180.png" />
      <link rel="icon" type="image/png" sizes="192x192" href="/static/icon-192.png" />
      <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23333' stroke-width='2'><path d='M4 19.5A2.5 2.5 0 0 1 6.5 17H20'/><path d='M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z'/></svg>" />
      ${EARLY_REQUESTS}
      ${EARLY_THEME}
      <link rel="stylesheet" href="/static/styles.bundle.css" />
      <link rel="modulepreload" href="/static/app.bundle.js" />
    </head>`;
}
