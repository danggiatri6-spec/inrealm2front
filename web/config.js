// Central Cloud API origin configuration for the InRealm2 Scene Viewer / Owner Console.
// Resolution order (first non-empty candidate wins):
//   1. window.INREALM_CONFIG.apiBaseUrl (deployment/runtime injection)
//   2. <meta name="inrealm-cloud-api-base" content="https://api.example.com" /> (deployment-time;
//      leave content empty to use the automatic default below)
//   3. Automatic default:
//        - localhost / 127.0.0.1 / [::1] / file://  -> http://127.0.0.1:8000 (local Cloud API)
//        - any other http(s) origin                 -> window.location.origin (same-origin deployment,
//          e.g. https://viewer.inrealm.cc with /api/* reverse-proxied to the Cloud API)
// URL query parameters (such as ?api=) are intentionally ignored so an untrusted link
// can never redirect API requests. The chosen value must be a bare http(s) origin
// (no credentials, path, query or fragment); anything else falls back to the automatic default.
(function () {
  const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
  const LOCAL_API = "http://127.0.0.1:8000";
  const KNOWN_API_ORIGINS = {
    "inrealm2-web.onrender.com": "https://inrealm2-api.onrender.com",
  };

  const loc = window.location || {};
  const isHttp = loc.protocol === "http:" || loc.protocol === "https:";
  const isLocalHost = !isHttp || LOCAL_HOSTS.indexOf(loc.hostname) !== -1;
  const defaultApi = isLocalHost
    ? LOCAL_API
    : (KNOWN_API_ORIGINS[loc.hostname] || loc.origin);

  function toBareOrigin(value) {
    if (typeof value !== "string") return null;
    const text = value.trim();
    if (!text || text.indexOf("?") !== -1 || text.indexOf("#") !== -1) return null;
    try {
      const parsed = new URL(text);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
      if (parsed.username || parsed.password) return null;
      if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
      return parsed.origin;
    } catch (_) {
      return null;
    }
  }

  const metaEl = document.querySelector('meta[name="inrealm-cloud-api-base"]');
  const metaApi = metaEl ? metaEl.getAttribute("content") : "";

  const raw = (
    (window.INREALM_CONFIG && window.INREALM_CONFIG.apiBaseUrl) ||
    metaApi ||
    ""
  ).trim();

  const apiBaseUrl = (raw && toBareOrigin(raw)) || defaultApi;
  const imagoApiBaseUrl = toBareOrigin(window.INREALM_CONFIG && window.INREALM_CONFIG.imagoApiBaseUrl) || "https://api.inrealm.cc";
  const plantPackBaseUrl = (
    (window.INREALM_CONFIG && typeof window.INREALM_CONFIG.plantPackBaseUrl === "string" && window.INREALM_CONFIG.plantPackBaseUrl.trim()) ||
    "/plant-pack/"
  );

  window.INREALM_CONFIG = Object.assign(
    {},
    window.INREALM_CONFIG || {},
    { apiBaseUrl: apiBaseUrl, imagoApiBaseUrl: imagoApiBaseUrl, plantPackBaseUrl: plantPackBaseUrl }
  );
})();
