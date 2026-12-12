const REMOTE_API = "https://helpus-8xxd.onrender.com";

window.FW_CONFIG = {
  apiBase: REMOTE_API,
  API_BASE: REMOTE_API,
  center: [34.88, -1.32],
  zoom: 10,
  smsGatewayNumber: "",
  emergency: { civilProtection: "14", forests: "1070" },
  riskOverlay: { url: "data/risk_tlemcen.png", bounds: [[34.10, -2.25], [35.30, -0.85]] },
  burnOverlay: { url: "data/dnbr.png", bounds: null },
  modelUrl: "",
  watchThreshold: 0.85,
  watchFrames: 3,
  watchIntervalMs: 2500
};

window.HELPUS_API_BASE = REMOTE_API;
window.API_BASE = REMOTE_API;
window.API_URL = REMOTE_API;

// 1. Redirection automatique de fetch() vers Render
const _origFetch = window.fetch;
window.fetch = function (input, init) {
  if (typeof input === "string") {
    if (input.startsWith("/api/")) input = REMOTE_API + input;
    else if (input.includes("localhost:8000")) input = input.replace(/http:\/\/localhost:8000/g, REMOTE_API);
  }
  return _origFetch.call(this, input, init);
};

// 2. Redirection automatique de EventSource (flux temps réel SSE)
if (window.EventSource) {
  const _OrigES = window.EventSource;
  window.EventSource = function (url, config) {
    if (typeof url === "string" && url.startsWith("/api/")) {
      url = REMOTE_API + url;
    }
    return new _OrigES(url, config);
  };
}
