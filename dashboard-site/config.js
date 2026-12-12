// Configuration publique de l'app (aucun secret ici : les clés restent dans server/.env)
window.FW_CONFIG = {
  // Centre de la carte : wilaya de Tlemcen
  center: [34.88, -1.32],
  zoom: 10,

  // Numéro du téléphone passerelle SMS de la salle opérationnelle (Android + sms-gate.app).
  // Les SMS reçus sont transformés en incidents par le serveur (/api/sms/inbound).
  // Vide = le téléphone du citoyen ouvre l'app SMS et le citoyen choisit le destinataire.
  smsGatewayNumber: "",

  // Numéros d'appel direct du bloc « sans internet » (vérifier avec la Protection Civile
  // et la Conservation des Forêts présentes à l'événement)
  emergency: {
    civilProtection: "14",
    forests: "1070"
  },

  // Carte de risque exportée par gee/1_carte_risque.js
  // 1. enregistrer le PNG sous web/data/risk_tlemcen.png
  // 2. coller ici les bornes imprimées par le script : [[sud, ouest], [nord, est]]
  riskOverlay: {
    url: "data/risk_tlemcen.png",
    bounds: [[34.10, -2.25], [35.30, -0.85]]
  },

  // Zone brûlée (dNBR) exportée par gee/2_zones_brulees_dnbr.js (optionnel)
  burnOverlay: {
    url: "data/dnbr.png",
    bounds: null            // ex. [[34.72, -1.50], [34.83, -1.36]]
  },

  // Modèle Teachable Machine (images) : classes "feu", "fumee", "normal"
  // ex. "https://teachablemachine.withgoogle.com/models/XXXXXXX/"  ou  "model/" (copie locale)
  modelUrl: "",

  // Mode tour de guet : seuil et nombre d'images consécutives avant alerte
  watchThreshold: 0.85,
  watchFrames: 3,
  watchIntervalMs: 2500
};
window.HELPUS_API_BASE = "https://helpus-8xxd.onrender.com";
window.API_BASE = "https://helpus-8xxd.onrender.com";
window.API_URL = "https://helpus-8xxd.onrender.com";
window.CONFIG = Object.assign(window.CONFIG || {}, {
  API_BASE: "https://helpus-8xxd.onrender.com",
  apiBase: "https://helpus-8xxd.onrender.com"
});
