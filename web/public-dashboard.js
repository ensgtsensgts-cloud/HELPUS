
"use strict";

// ========================================
// HELP US - PUBLIC DASHBOARD
// Public read-only information
// ========================================

const API = window.location.origin;

let publicMap = null;
let incidentLayer = null;
let towerLayer = null;

// ========================================
// 1. INITIALIZE MAP
// ========================================

function initializeMap() {
  if (publicMap) return;

  publicMap = L.map("map").setView([34.88, -1.32], 9);

  // Satellite / aerial base map
  const satellite = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      maxZoom: 18,
      attribution: "Imagery © Esri"
    }
  );

  const street = L.tileLayer(
    "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    {
      maxZoom: 19,
      attribution: "© OpenStreetMap"
    }
  );

  satellite.addTo(publicMap);

  L.control.layers({
    "Satellite": satellite,
    "Street Map": street
  }).addTo(publicMap);

  incidentLayer = L.layerGroup().addTo(publicMap);
  towerLayer = L.layerGroup().addTo(publicMap);
}

// ========================================
// 2. FETCH PUBLIC API DATA
// ========================================

async function getPublicData(endpoint) {
  const response = await fetch(API + endpoint);

  if (!response.ok) {
    throw new Error(
      endpoint + " returned HTTP " + response.status
    );
  }

  return response.json();
}

// ========================================
// 3. FORMAT DATE
// ========================================

function formatDate(timestamp) {
  if (!timestamp) return "Not available";

  const date = new Date(timestamp * 1000);

  if (Number.isNaN(date.getTime())) {
    return "Not available";
  }

  return date.toLocaleString();
}

// ========================================
// 4. INCIDENT STATUS
// ========================================

function statusLabel(status) {
  const labels = {
    new: "New",
    en_route: "Response team en route",
    controlled: "Controlled",
    out: "Extinguished",
    non_urgent: "Non-urgent"
  };

  return labels[status] || status || "Unknown";
}

// ========================================
// 5. DISPLAY STATISTICS
// ========================================

function updateStatistics(incidents, towers) {

  const active = incidents.filter(item =>
    item.status === "new" ||
    item.status === "en_route"
  );

  document.getElementById("total-incidents").textContent =
    incidents.length;

  document.getElementById("active-incidents").textContent =
    active.length;

  document.getElementById("total-towers").textContent =
    towers.length;
}

// ========================================
// 6. DISPLAY INCIDENTS
// ========================================

function displayIncidents(incidents) {

  const container = document.getElementById("incidents-list");

  container.replaceChildren();

  if (!incidents.length) {
    container.textContent = "No public incidents available.";
    return;
  }

  incidents.forEach(incident => {

    const card = document.createElement("article");
    card.className = "incident";

    const title = document.createElement("h3");
    title.textContent =
      incident.classification?.label_fr ||
      incident.classification?.label ||
      incident.category ||
      "Reported incident";

    const status = document.createElement("p");
    status.textContent =
      "Status: " + statusLabel(incident.status);

    const date = document.createElement("p");
    date.textContent =
      "Reported: " + formatDate(incident.created_at);

    card.append(title, status, date);
    container.appendChild(card);
  });
}

// ========================================
// 7. DISPLAY TOWERS
// ========================================

function displayTowers(towers) {

  const container = document.getElementById("towers-list");

  container.replaceChildren();

  towers.forEach(tower => {

    const card = document.createElement("article");
    card.className = "incident tower";

    const title = document.createElement("h3");
    title.textContent =
      tower.name_en ||
      tower.name_fr ||
      tower.name_ar ||
      tower.id;

    const details = document.createElement("p");
    details.textContent =
      "ID: " + tower.id;

    const sensors = document.createElement("p");
    sensors.textContent =
      "Sensors: " +
      (Array.isArray(tower.sensors)
        ? tower.sensors.join(", ")
        : "Not specified");

    card.append(title, details, sensors);
    container.appendChild(card);
  });
}

// ========================================
// 8. MAP INCIDENTS
// ========================================

function addIncidentMarkers(incidents) {

  incidentLayer.clearLayers();

  incidents.forEach(incident => {

    if (
      typeof incident.lat !== "number" ||
      typeof incident.lon !== "number"
    ) return;

    const marker = L.circleMarker(
      [incident.lat, incident.lon],
      {
        radius: 8,
        color: "#ff4d4f",
        fillColor: "#ff4d4f",
        fillOpacity: 0.8
      }
    );

    marker.bindPopup(
      "Incident #" + incident.id +
      "<br>Status: " + statusLabel(incident.status)
    );

    marker.addTo(incidentLayer);
  });
}

// ========================================
// 9. MAP TOWERS
// ========================================

function addTowerMarkers(towers) {

  towerLayer.clearLayers();

  towers.forEach(tower => {

    if (
      typeof tower.lat !== "number" ||
      typeof tower.lon !== "number"
    ) return;

    const marker = L.marker([tower.lat, tower.lon]);

    marker.bindPopup(
      tower.name_fr || tower.name_ar || tower.id
    );

    marker.addTo(towerLayer);
  });
}

// ========================================
// 10. LOAD ALL PUBLIC DATA
// ========================================

async function loadPublicDashboard() {

  const connection = document.getElementById("connection-status");

  try {

    connection.textContent = "Loading public data...";

    const [incidents, towerData] = await Promise.all([
      getPublicData("/api/incidents"),
      getPublicData("/api/towers")
    ]);

    if (!Array.isArray(incidents)) {
      throw new Error("Unexpected incidents response");
    }

    const towers = Array.isArray(towerData.towers)
      ? towerData.towers
      : [];

    initializeMap();

    updateStatistics(incidents, towers);

    displayIncidents(incidents);
    displayTowers(towers);

    addIncidentMarkers(incidents);
    addTowerMarkers(towers);

    connection.textContent =
      "Connected — Public data loaded successfully.";

    document.getElementById("last-update").textContent =
      "Last update: " + new Date().toLocaleString();

  } catch (error) {

    console.error("HELP US Public Dashboard:", error);

    connection.textContent =
      "Unable to connect to the server. Please refresh later.";
  }
}

// ========================================
// 11. START
// ========================================

loadPublicDashboard();

// Refresh every 60 seconds
setInterval(loadPublicDashboard, 60000);
