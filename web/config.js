// Central Cloud API origin configuration for the InRealm2 Scene Viewer.
// Resolution order:
//   1. window.INREALM_CONFIG.apiBaseUrl (deployment/runtime injection)
//   2. <meta name="inrealm-cloud-api-base" content="https://api.example.com" /> (deployment-time)
//   3. Default local Cloud API origin: http://127.0.0.1:8000
// Optional dedicated signaling origins (when signaling runs on a different host
// than apiBaseUrl) can be set as window.INREALM_CONFIG.signalingOrigins = ["https://signal.example.com"].
(function () {
  const metaEl = document.querySelector('meta[name="inrealm-cloud-api-base"]');
  const metaApi = metaEl ? metaEl.getAttribute("content") : "";
  const defaultApi = "http://127.0.0.1:8000";

  const raw = (
    (window.INREALM_CONFIG && window.INREALM_CONFIG.apiBaseUrl) ||
    metaApi ||
    defaultApi
  ).trim();

  let normalizedOrigin = defaultApi;
  try {
    const parsed = new URL(raw);
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password) {
      normalizedOrigin = parsed.origin;
    }
  } catch (_) {
    // Keep safe default if configured value is malformed
  }

  window.INREALM_CONFIG = Object.assign(
    { apiBaseUrl: normalizedOrigin },
    window.INREALM_CONFIG || {},
    { apiBaseUrl: normalizedOrigin }
  );
})();
