// Configuration publique de l'app & liaison au serveur principal
const REMOTE_API = "https://helpus-8xxd.onrender.com";

window.FW_CONFIG = {
  apiBase: REMOTE_API,
  API_BASE: REMOTE_API,
  center: [34.88, -1.32],
  zoom: 10,
  smsGatewayNumber: "",
  emergency: {
    civilProtection: "14",
    forests: "1070"
  },
  riskOverlay: {
    url: "data/risk_tlemcen.png",
    bounds: [[34.10, -2.25], [35.30, -0.85]]
  },
  burnOverlay: {
    url: "data/dnbr.png",
    bounds: null
  },
  modelUrl: "",
  watchThreshold: 0.85,
  watchFrames: 3,
  watchIntervalMs: 2500
};

window.HELPUS_API_BASE = REMOTE_API;
window.API_BASE = REMOTE_API;
window.API_URL = REMOTE_API;

// Redirige automatiquement tous les appels /api/... vers le serveur Render
(function () {
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    if (typeof input === "string" && input.startsWith("/api/")) {
      input = REMOTE_API + input;
    }
    return origFetch.call(this, input, init);
  };
})();
