<p align="center"><img src="web/img/logo.png" width="140" alt="Help Us"></p>

# Help Us — plateforme anti-feux de forêt

Système intégré de **détection précoce et d'alerte rapide des feux de forêt** pour l'Algérie, conçu par l'équipe HELP US pour ECO-AWARE 2026 (ESSA Tlemcen, 10–12 décembre 2026).

Help Us relie **le citoyen, les tours de guet, les satellites et quatre agences** (Protection Civile, Conservation des Forêts, Gendarmerie Nationale, Croissant-Rouge Algérien). Il continue de fonctionner **sans internet** grâce au GSM (appel, SMS). Il fonctionne aussi **sans aucun réseau** : le signalement passe de téléphone en téléphone, puis par une tour de guet en LoRa ou par satellite.

> **Ce qui est réel et ce qui est simulé.** Tout le logiciel fonctionne réellement : application, serveur, alertes Telegram / e-mail, SMS entrants, analyse d'image, satellite FIRMS, centre de commandement multi-agences, assistant Ibo, et transfert d'un signalement entre deux téléphones par QR sans réseau. Ce qui demande un matériel que nous n'avons pas est **simulé et marqué comme tel** :
> - la radio LoRa 433 MHz (SX1278 / RFM95) et la liaison satellite des tours ;
> - les boîtiers ESP32 des tours et leurs capteurs (BME280, MLX90614, MH-Z19B, radar Doppler HB100) : les valeurs affichées sont simulées ;
> - les actionneurs des tours (brumisation, extinction automatique, réservoir), les drones Drone-in-a-Box, le largage de capsules et le « flux vidéo drone » (image de synthèse marquée « FLUX SIMULÉ ») ;
> - la Simulation 3D est un modèle illustratif, pas un relevé du terrain ;
> - le Wi-Fi Direct, qu'aucun navigateur ne permet.
>
> La simulation utilise la vraie physique : bilan de liaison, sensibilité des récepteurs, temps d'antenne LoRa. Les positions des tours **et de la couche locale (forêts, casernes, points d'eau)** sont des positions de démonstration, approximatives et non officielles.

## Architecture

```mermaid
flowchart LR
  subgraph Citoyen
    APP[App PWA AR/FR<br/>photo + IA + GPS]
    IBO[Assistant Ibo<br/>toute question, voix, hors ligne]
    OFF[Sans internet<br/>appel 14 / 1070 · SMS + GPS]
    MESH[Radar hors réseau<br/>QR téléphone → téléphone<br/>Bluetooth → boîtier de tour]
  end
  subgraph Terrain
    TOW[Tours de guet<br/>caméra IA / thermique<br/>LoRa 433 MHz · capteurs T° + CO2 · satellite]
  end
  subgraph Satellites et données
    FIRMS[NASA FIRMS<br/>VIIRS 375 m · MODIS 1 km]
    GEE[Google Earth Engine<br/>carte de risque AHP · dNBR]
    OM[Open-Meteo<br/>météo + relief]
  end
  APP -- internet --> SRV
  OFF -- SMS GSM --> GW[Passerelle Android] -- webhook --> SRV
  MESH -- porté par un autre téléphone --> SRV
  MESH -- Bluetooth --> TOW
  TOW -- alerte signée LoRa / sat. --> SRV
  FIRMS --> SRV
  OM --> SRV
  GEE -- couches PNG --> APP
  IBO -- Groq / Gemini / Claude --> SRV
  SRV[Serveur FastAPI<br/>fusion · YOLOv8 + contexte<br/>analyse satellite · secrets] --> TG[Telegram]
  SRV --> MAIL[E-mail]
  SRV --> SMS[SMS]
  SRV --> CC[Centre de commandement<br/>4 agences, 4 comptes]
  CC -- statut --> APP
```

| Composant | Fichiers | Rôle |
| --- | --- | --- |
| App citoyenne (PWA installable) | `web/index.html`, `web/app.js`, `web/style.css`, `web/i18n.js`, `web/config.js`, `web/sw.js`, `web/manifest.webmanifest` | Carte (risque, NASA, feux, tours), signalement en 3 gestes, IA photo, mode tour de guet, bloc « sans internet », **radar hors réseau**, urgence, conseils, arabe / français |
| Assistant Ibo | `web/chatbot.js`, `web/ibo_kb.js`, `server/assistant.py` | Répond à toute question en darija, arabe standard et français, à l'écrit ou à la voix. Il déclenche les actions de l'app. Sans clé ni internet, il utilise le moteur sémantique local |
| Serveur d'alerte | `server/main.py`, `server/db.py`, `server/geo.py`, `server/alerts.py` | Signalements web, SMS et hors réseau ; fusion des doublons ; enrichissement ; alertes multi-canal ; API |
| Connexion des agences (RBAC) | `server/auth.py` | 4 comptes dans `.env`, jetons signés, permissions par agence |
| Tours de guet + LoRa / satellite | `server/towers.py`, `server/data_static/towers.json` | Tour la plus proche, bilan de liaison LoRa 433 MHz, chemin vers le centre (direct, 2 sauts ou satellite), certificat HMAC, **fusion multi-capteurs** (température + CO2) |
| Carte hors ligne | `web/data/tlemcen_layers.geojson`, `server/geo.py` | Fonds sans clé (Esri, OpenTopoMap, OSM) + couche locale de Tlemcen ; contexte et itinéraire estimés sans internet |
| Coordination + rapport | `server/auth.py`, `server/db.py`, `server/main.py`, `web/dashboard.js` | Demandes d'appui entre agences, barre partagée, rapport officiel imprimable / PDF |
| Déploiement | `render.yaml`, `Procfile`, `.python-version` | Hébergement gratuit sur Render.com |
| Analyse d'image + classification | `server/vision.py`, `server/requirements-vision.txt` | YOLOv8 (ultralytics) avec méthode de repli ; décision **urgente / non urgente** selon le contexte |
| Analyse satellite | `server/firesat.py` | Regroupement FIRMS, surface (ha), direction de propagation (boussole + degrés), intensité (FRP + dNBR) |
| Modèle HELP US | `server/ml/` | Potentiel de propagation (second avis, fiabilité mesurée) |
| Centre de commandement | `web/dashboard.html`, `web/dashboard.js` | Interface tactique, connexion par agence, mission propre à chaque agence, carte, capteurs des tours, coordination, rapport officiel, journal, simulations |
| Télédétection | `gee/1_carte_risque.js`, `gee/2_zones_brulees_dnbr.js` | Carte de sensibilité (Sentinel-2, WorldCover, DEM, FIRMS) et zones brûlées dNBR |

## Correspondance avec la grille officielle (120 points)

| # | Critère officiel | Points | Ce que Help Us apporte | Où le montrer |
| --- | --- | --- | --- | --- |
| 1 | Cartographie et localisation des zones à risque et des départs de feu déclarés | 20 | Carte de sensibilité par satellite (6 facteurs, AHP, 5 classes) ; risque météo du jour ; points chauds NASA FIRMS ; **surface, direction et intensité** de chaque feu satellite ; feux signalés ; réseau de tours ; zones brûlées dNBR ; itinéraire caserne → feu | Carte de l'app, centre de commandement, `gee/` |
| 2 | Détection et signalement (localisation, preuves visuelles ou données, description) | 15 | Photo + IA sur le téléphone + **YOLOv8 sur le serveur** ; GPS ou point placé sur la carte ; description ; capteurs des tours ; satellite automatique ; **classification contextuelle** qui écarte barbecues et petits feux encadrés (pas de fausse alerte) | Onglet Signaler, simulation « Barbecue » |
| 3 | Mécanisme d'alerte rapide vers les services concernés | 15 | Telegram, e-mail, SMS, centre de commandement qui sonne ; alerte enrichie (caserne, trajet, eau, villages sous le vent, surface / direction / intensité) ; **certificat de la tour** ; SMS sans internet ; **relais sans aucun réseau** (QR, Bluetooth, LoRa, satellite) ; chaque agence voit sa mission | Démo, `/api/health` |
| 4 | Conseils de prévention et numéros d'urgence | 10 | Bloc « sans internet » (14, 1070, SMS + GPS) ; 14 / 1021 / 1070 / 1055 / 1548 en un geste ; conseils hors ligne ; message de sensibilisation automatique pour un feu non urgent ; **Ibo répond à toute question** (47 intentions hors ligne + API gratuites) | Onglets Urgence, Conseils, Ibo |
| 5 | Ergonomie, accessibilité et facilité d'utilisation | 15 | Ibo à la voix ; mobile d'abord ; installable ; arabe RTL / français sans rechargement ; radar visuel qui montre la tour la plus proche ; centre de commandement sombre, lisible au vidéoprojecteur | Téléphone + vidéoprojecteur |
| 6 | Qualité technique et documentation | 10 | Secrets côté serveur, jetons signés, permissions vérifiées côté serveur, limitation de débit, suppression des doublons, repli automatique (YOLO → méthode couleurs, API → moteur local), simulations marquées, métriques publiées honnêtement | Ce README, code |
| 7 | Présentation orale (5 à 7 min + questions) | 10 | Scénario de démo ci-dessous | — |
| 8 | Respect du temps et du format de rendu | 5 | Rendu visé à 11h00 le samedi | — |
| 9 | Jeu d'échecs | 10 | Joueur désigné par l'équipe | — |
| 10 | Ping-pong | 5 | Joueur désigné par l'équipe | — |
| Bonus | Démonstration / simulation fonctionnelle | +5 | 5 scénarios en un clic + transfert réel entre 2 téléphones sans réseau | Démo |

## Lancer en local

Prérequis : Python 3.10 ou plus récent, un navigateur Chrome.

```bash
cd server
python -m venv .venv
source .venv/bin/activate                 # Windows : .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env                      # Windows : copy .env.example .env
# ouvrir .env : changer les 4 mots de passe AUTH_*, mettre une SECRET_KEY
python -c "import secrets; print(secrets.token_hex(32))"   # → coller dans SECRET_KEY
uvicorn main:app --host 0.0.0.0 --port 8000
```

- App citoyenne : http://localhost:8000/
- Centre de commandement : http://localhost:8000/dashboard.html (choisir l'agence, puis l'identifiant et le mot de passe de `.env`)
- État de tous les modules : http://localhost:8000/api/health (canaux d'alerte, moteur d'image, assistant, agences, tours)

**Sur un téléphone**, le GPS, la caméra et l'installation exigent HTTPS. Le plus simple est `cloudflared tunnel --url http://localhost:8000`. Il donne une adresse `https://…trycloudflare.com` gratuite, à mettre dans `PUBLIC_URL`. Ensuite, dans Chrome Android, touchez « Installer l'app » ; sur iPhone, Partager → « Sur l'écran d'accueil ».

**Options :**

| Option | Comment | Sans elle |
| --- | --- | --- |
| Alertes Telegram / e-mail / SMS | `TELEGRAM_*`, `SMTP_*`, `SMS_GATEWAY_*` dans `.env` | Journalisé « non configuré » / SMS simulé |
| Satellite automatique | `FIRMS_MAP_KEY` (gratuite) | Bouton « Détection satellite » du centre de commandement |
| Ibo « toute question » | `GROQ_API_KEY` ou `GEMINI_API_KEY` (gratuites) | Moteur sémantique local hors ligne |
| YOLOv8 | `pip install -r requirements-vision.txt` + `YOLO_FIRE_MODEL` | Méthode de repli (couleurs), toujours active |

## Centre de commandement multi-agences (RBAC)

Chaque agence a **son propre compte** dans `server/.env` (`AUTH_PROTECTION_CIVILE=pc:motdepasse`, etc.). À la connexion, le serveur renvoie un jeton signé HMAC-SHA256 (`SECRET_KEY`), valable `TOKEN_TTL_H` heures. Le jeton est gardé dans `sessionStorage` et le mot de passe n'est jamais stocké. **Chaque permission est vérifiée par le serveur**, pas seulement cachée dans l'interface.

| Agence | Mission affichée | Statuts | Actions | Couches propres |
| --- | --- | --- | --- | --- |
| 🚒 Protection Civile | Caserne, itinéraire + temps d'arrivée, points d'eau, vent, direction de propagation | tous | Équipe envoyée, moyens aériens, ravitaillement en eau ; simulations | Itinéraire rouge, casernes, points d'eau |
| 🌲 Conservation des Forêts | Couvert forestier, risque météo, modèle HELP US, tours proches, plan de reboisement (dNBR) | Maîtrisé, éteint, fausse alerte, non urgent | Vérification par la tour, brigade forestière, reboisement, relevé dNBR ; détection de tour ; simulations | Tours, points d'eau |
| 🛡️ Gendarmerie Nationale | Périmètre de 3 km, points de contrôle sous le vent, axe des secours à garder libre, localités, enquête | aucun (lecture) | Fermer / rouvrir un axe, escorte, enquête | Périmètre bleu, points de contrôle 🚧, axe des secours |
| ⛑️ Croissant-Rouge Algérien | Villages sous le vent, direction d'évacuation (contre le vent), écoles et centres de santé, premiers secours | aucun (lecture) | Évacuation, poste de secours, hébergement, familles informées | Secteur menacé (8 km), point de rassemblement ⛑️ |

En haut de l'écran : nom de l'agence (français + arabe), badge, permissions, heure, état « EN DIRECT ».

Le reste de l'écran comprend :
- une barre d'indicateurs (feux urgents, non urgents filtrés, satellite, tours en ligne, alertes, relais hors réseau) ;
- la barre **📣 Coordination** (demandes d'appui entre agences, visible par toutes) ;
- le fil filtrable, l'onglet **🗼 Capteurs des tours** et la carte (fonds sans clé : Esri gris foncé, satellite Esri, OpenTopoMap, OSM, ou fond local hors ligne) ;
- le détail de l'incident : bouton **📄 Générer Rapport Officiel**, mission, coordination inter-agences, classification, analyse satellite, certificat de tour avec la double vérification des capteurs, signalements et photos, alertes, actions de chaque agence ;
- le journal défilant et l'alarme sonore.

Les badges sont des émojis neutres : aucun emblème officiel n'est reproduit.

## Tours de guet, LoRa et satellite

- 7 tours de démonstration sur les crêtes boisées de Tlemcen (`server/data_static/towers.json`) : Hafir, Terny (relais, ajoutée en v8), Zarifet, Aïn Fezza, Beni Snous, Sebdou et Fellaoucene. **Remplacez-les par les positions officielles des postes de vigie.**
- Chaque signalement urgent (citoyen, SMS, hors réseau, capteur de tour) est confié à la tour la plus proche à moins de 15 km. La tour **signe** l'alerte (HMAC-SHA256, identifiant `HU-HAFIR-XXXXXXXXXX`) et l'envoie au centre de commandement :
  - **LoRa 433 MHz** (module SX1278 / RFM95) direct si le bilan de liaison passe : 14 dBm, antennes 6 et 8 dBi, affaiblissement en espace libre, marge de 18 dB pour la forêt et le relief, sensibilité SX127x de SF7 à SF12, marge de 6 dB ;
  - sinon **2 sauts** par une autre tour ;
  - sinon **satellite** (message court de type Iridium SBD), par exemple pour la tour de Fellaoucene.
- Le temps d'antenne est calculé avec la formule Semtech. Tout s'affiche dans le centre de commandement (RSSI, SF, ms) et dans le message Telegram, avec la mention « radio simulée ».
- Matériel visé pour un vrai déploiement, par tour : ESP32 + module LoRa SX1278 / RFM95 (433 MHz), BME280, MLX90614, MH-Z19B, panneau solaire, caméra IA. Au centre : une passerelle LoRa.
- Fréquence : `LORA_FREQ_MHZ=433` par défaut. Attention à la variante commandée : en 433 MHz il faut un SX1278 (modules RFM96W / RFM98W ou « Ra-02 ») ; le RFM95W (SX1276) est la version 868/915 MHz. Avec des modules 868 MHz, mettre `LORA_FREQ_MHZ=868` et le bilan de liaison est recalculé. À 433 MHz l'affaiblissement est plus faible (≈ 6 dB de moins qu'à 868 MHz), donc la portée en relief est meilleure.

### Fusion multi-capteurs (double vérification physique)

Chaque carte de tour (onglet **🗼 Capteurs des tours** et fenêtre de la tour sur la carte) affiche, rafraîchi toutes les 8 s :

| Capteur | Mesure | Seuil d'alarme |
| --- | --- | --- |
| 📶 LoRa SX1278 / RFM95 433 MHz | RSSI (dBm), SF, accusé de réception (ACK) | — |
| 🌡️ BME280 | Température de l'air (°C), humidité (%) | air + 8 °C au-dessus de l'ambiant |
| 🔴 MLX90614 (infrarouge) | Température de surface vue par la tour (°C) | ≥ 60 °C |
| 🫧 MH-Z19B | CO2 (ppm) | > 1000 ppm = combustion |

Règle : **feu confirmé** si (IR ≥ 60 °C ou air + 8 °C) **ET** CO2 > 1000 ppm ; « à vérifier » si un seul des deux ; sinon normal. Les seuils sont réglables (`IR_ALARM_C`, `AMBIENT_RISE_C`, `CO2_ALARM_PPM`).

Pendant une simulation (citoyen, satellite, tour, hors réseau), **la tour la plus proche voit monter sa température et son CO2** en quelques secondes : la carte passe au rouge « 🔥 FEU CONFIRMÉ », l'icône clignote, le journal l'annonce et la classification ajoute « double vérification physique de la tour X : IR … °C + CO2 … ppm ». Le scénario « Barbecue » ne fait rien monter. Les valeurs reviennent à la normale en 15 min. **Toutes ces valeurs sont simulées** tant qu'aucun boîtier réel n'envoie ses mesures ; elles sont marquées « simulé » à l'écran et dans le rapport.

## Carte hors ligne et couche locale de Tlemcen

- **Aucune clé d'API** : fonds Esri gris foncé (tactique), Esri World Imagery (satellite), OpenTopoMap (relief) et OpenStreetMap. L'ancien fond CARTO, qui affichait « API KEY REQUIRED », est supprimé.
- **Repli automatique** : si le fond choisi n'arrive pas (6 tuiles en erreur sans aucune réussie), la carte passe sur un fond local uni et affiche la couche locale. Un message le signale.
- **Couche locale** `web/data/tlemcen_layers.geojson` (≈ 10 Ko, gardée par le service worker de l'app) : 8 massifs forestiers (Hafir, Zarifet, Mefrouche, Aïn Fezza, Beni Snous, Sebdou, Fellaoucene, Ahfir), 9 unités de la Protection Civile, 8 points d'eau (barrages, retenues, points d'eau forestiers), 14 localités, avec noms en français et en arabe. **Données de démonstration : positions approximatives, non officielles.** Pour la remplacer : export GeoJSON de la Conservation des Forêts / Protection Civile / ANBT, ou extrait OSM (overpass-turbo, même propriétés `kind`, `name_fr`, `name_ar`).
- **Contexte sans internet** : si OpenStreetMap (Overpass) ne répond pas, le serveur utilise la même couche locale (caserne la plus proche à 40 km, points d'eau à 10 km, localités et villages sous le vent à 10 km, forêt à moins de 500 m). Si OSRM ne répond pas, l'itinéraire est **estimé** : distance directe × 1,4 à 45 km/h (`OFFLINE_ROAD_FACTOR`, `OFFLINE_TRUCK_KMH`), affiché « estimation hors ligne » et tracé en pointillé dans le rapport.

## Coordination inter-agences

Dans la fiche de chaque incident, la section **📣 Coordination inter-agences** propose des boutons d'appui immédiat vers les autres agences (jamais vers soi-même), avec une précision facultative (ex. « RN22 entre Hafir et Terny ») :

| Demande | Agence sollicitée |
| --- | --- |
| 🚧 Fermeture d'un axe routier · 🚓 Escorte / axe des secours dégagé | 🛡️ Gendarmerie |
| 🏃 Évacuation des habitants · ⛑️ Poste de premiers secours / ambulances | ⛑️ Croissant-Rouge |
| 💧 Renfort en eau (camions-citernes) · 🚒 Renfort d'engins | 🚒 Protection Civile |
| 🗼 Vérification par la tour de guet · 🌲 Brigade forestière | 🌲 Forêts |

La demande apparaît **en direct** dans la barre partagée en haut de tous les centres connectés. L'agence sollicitée entend l'alarme, voit « 1 pour vous » et peut **Accepter**, **Refuser** puis marquer **Terminée** ; le demandeur est prévenu. Seule l'agence destinataire peut répondre (contrôlé par le serveur). Tout est tracé dans le journal, dans les actions de l'incident et dans le rapport.

## Rapport officiel (imprimable / PDF)

Le bouton **📄 Générer Rapport Officiel** ouvre une page prête à imprimer (A4) ou à « Enregistrer en PDF » depuis le navigateur. Elle contient : logo Help Us, nom de l'agence connectée (FR + AR), référence `HU-AAAAMMJJ-n°-AGENCE`, date, coordonnées WGS84, classification, **surface, direction (boussole) et intensité**, unité la plus proche, **itinéraire d'intervention** (km, temps d'arrivée, OSRM ou estimation), points d'eau, localités sous le vent, météo, **croquis de l'intervention** dessiné sans fond de carte (fonctionne hors ligne), certificat de la tour avec les capteurs, demandes de coordination et actions, bloc de signature. Un incident de simulation est marqué comme tel. Autorisez les fenêtres pop-up pour le centre de commandement.

## Radar hors réseau et relais (Store-Carry-Forward)

Onglet **📡 Radar** de l'app, ouvert aussi depuis la feuille « Internet coupé ».

1. Sans réseau, le signalement est gardé dans le téléphone avec un identifiant unique (`msg_id`).
2. Le radar animé montre les tours à leur vraie direction et distance (liste gardée dans le téléphone). Il affiche aussi la tour la plus proche et si elle est dans la portée LoRa.
3. Trois façons de faire sortir l'alerte :
   - **QR (réel, aucun réseau nécessaire)** : le téléphone A affiche un QR (`HU1:` + JSON en base64). Le téléphone B le scanne (caméra, `BarcodeDetector`) ou colle le code. B garde le message et **l'envoie tout seul** dès qu'il retrouve internet (`POST /api/mesh/relay`), avec la liste des sauts.
   - **Bluetooth (Web Bluetooth, Chrome Android)** : envoi au boîtier de la tour (`HelpUs-Relay`, service Nordic UART). **Il faut le boîtier ESP32.**
   - **Simulation jury** : animation téléphone A → téléphone B → tour → centre, puis un vrai incident « hors réseau » apparaît sur le centre de commandement avec son certificat de tour.
4. Si plusieurs téléphones portent le même message, ou si A le renvoie lui-même plus tard, le serveur ne le compte qu'une fois (table `mesh_seen`).
5. Le Wi-Fi Direct n'existe pas dans les navigateurs. Il est prévu dans une version Android native (Nearby Connections). Un navigateur ne peut pas non plus savoir s'il reste du GSM : l'app propose donc toujours SMS et appel en premier.

## Analyse d'image (YOLOv8) et classification contextuelle

**Moteur d'image (`server/vision.py`) :**

- **YOLOv8** (ultralytics) quand le paquet est installé (`requirements-vision.txt`) et que `YOLO_FIRE_MODEL` pointe vers des poids feu / fumée. Par exemple, un YOLOv8n entraîné sur le jeu public D-Fire, classes `fire` et `smoke` : `yolo detect train data=dfire.yaml model=yolov8n.pt epochs=50`. En option, `YOLO_CONTEXT_MODEL=yolov8n.pt` (COCO) repère personnes, chaises et tables autour du feu, signe d'un barbecue.
- **Repli intelligent** (toujours disponible) : règles de couleur des flammes (Chen 2004), pixels gris de fumée dans le haut de l'image, part de végétation verte et sèche, nombre de cases d'une grille 4 × 4 touchées par le feu (étendue).
- Le repli prend la main si ultralytics manque, si les poids manquent, s'il n'y a pas de GPU avec `YOLO_ON_CPU=0`, ou si YOLO échoue. La réponse indique toujours le moteur utilisé (`yolov8-cpu`, `yolov8-gpu`, `heuristic`).

**Décision finale = image + contexte**, pour les photos citoyennes **et** les détections satellite :

| Résultat | Quand | Effet |
| --- | --- | --- |
| 🔥 **Feu de forêt — alerte immédiate** | Fumée dense ou flammes étendues ; feu qui se propage ; 3 témoins ; satellite significatif ; tour de guet ; mots « forêt, propagation, maison » ; forêt à moins de 500 m + risque météo élevé ; **petit feu mais en forêt** (interdit) | Telegram, e-mail, SMS, tour, alarme |
| 🟢 **نشاط حراري محدود (Non-Urgent)** | Petit feu encadré (barbecue, réchaud, petits déchets) **loin d'un couvert dense** et rien qui aggrave. Satellite : 1 seul pixel faible (< 5 MW) hors forêt, brûlage agricole probable | **Aucune alarme externe**, incident grisé sur le centre de commandement, message de sensibilisation au citoyen |
| 🔥 « à vérifier » | Rien de clair | Alerte envoyée (sécurité d'abord) avec la mention « à vérifier » |

Un nouveau témoin peut faire passer un incident non urgent en urgent. La forêt proche est lue dans OpenStreetMap (`landuse=forest`, `natural=wood|scrub` à moins de 500 m).

## Analyse satellite : surface, direction, intensité

Pour chaque feu (points FIRMS regroupés à moins de 1,2 km), dans le centre de commandement **et** dans Telegram :

| Information | Calcul | Exemple |
| --- | --- | --- |
| 📐 Surface estimée | Pixels distincts × empreinte (VIIRS 375 m ≈ 14 ha, MODIS 1 km ≈ 100 ha), doublons entre satellites retirés. C'est un **majorant** ; la surface réelle vient ensuite du dNBR Sentinel-2 | `70.3 ha` |
| 🧭 Direction de propagation | Somme du vecteur vent (vers où il souffle, poids = km/h ÷ 10) et du vecteur pente montante (poids = pente % ÷ 5 ; relief lu par l'API d'altitude Open-Meteo, Copernicus DEM, 8 points à 400 m) | `Nord-Est 43°` / `شمال-شرق 43°` |
| 🔥 Intensité | FRP max : < 10 MW faible, 10–30 modérée, 30–100 élevée, > 100 (ou total > 200) critique ; relevée par le dNBR quand il est connu (classes USGS) | `élevée` / `مرتفعة` |

## Assistant Ibo

Bouton rond au logo, sur tous les écrans. Il propose des suggestions en un geste, la saisie, le micro et la lecture à voix haute. Il agit aussi directement dans l'app : signaler, radar, urgence, conseils, appeler le 14 ou le 1070, SMS avec GPS, couches de la carte, localisation.

| Situation | Moteur |
| --- | --- |
| En ligne + `GROQ_API_KEY` (gratuit) | Groq, modèle `GROQ_MODEL` (défaut `openai/gpt-oss-120b`) |
| En ligne + `GEMINI_API_KEY` (gratuit) | Gemini, modèle `GEMINI_MODEL` (défaut `gemini-3.5-flash-lite`) |
| En ligne + `ANTHROPIC_API_KEY` | Claude, modèle `ASSISTANT_MODEL` (défaut `claude-haiku-5-5`) |
| Sans clé, sans internet, ou API en erreur | **Moteur sémantique local** (`web/ibo_kb.js`) : 47 intentions, 233 phrases d'exemple en darija, arabe standard et français |

- `ASSISTANT_PROVIDER=auto` essaie Groq, puis Gemini, puis Claude, selon les clés présentes. Le premier qui répond gagne ; sinon le téléphone répond lui-même.
- Les modèles en ligne connaissent le projet (pour répondre au jury) et répondent aussi aux questions générales.
- Le serveur filtre toujours les actions : liste fermée, numéros autorisés.
- Le moteur local normalise l'arabe (voyelles, formes de l'alif, ة / ه, ى / ي) et le français (accents). Il compare la question aux exemples par TF-IDF sur les mots et les trigrammes de caractères, ce qui tolère l'orthographe libre de la darija. Il couvre les urgences (encerclé par le feu, fumée respirée, en voiture, maison menacée, extincteur), la prévention, la loi, le bénévolat, le reboisement, NDVI / NDMI / dNBR, FIRMS, Earth Engine, les tours, LoRa, le radar, l'IA, les agences et le projet.

Les noms de modèles changent souvent : ils se règlent dans `.env` sans toucher au code. Seul le chemin sans clé a été testé de bout en bout ; testez votre clé avant la démo.

## Mode sans internet (GSM)

1. Quand internet se coupe, la feuille « Internet coupé » s'ouvre. Elle propose : appeler le **14**, appeler le **1070**, **SMS avec GPS**, et ouvrir le **radar**.
2. Le SMS contient le type, les coordonnées, un lien de carte et une ligne machine `#FW <type> <lat>,<lon>`. Il part vers `smsGatewayNumber` (`web/config.js`), un téléphone Android avec « SMS Gateway for Android » qui appelle `POST /api/sms/inbound?token=…`.
3. Un signalement fait hors ligne est gardé et renvoyé au retour d'internet, sans doublon s'il a déjà été relayé.

## Modèle HELP US (`server/ml/`)

- Forêt aléatoire sur 66 feux documentés (météo du jour du feu + Landsat), 3 classes de taille.
- **Mesure honnête (validation croisée 5 × 10)** : précision 0,312 contre 0,303 pour un modèle naïf. Le modèle est donc affiché comme « second avis, fiabilité faible ». La couleur de la carte suit l'indice météo et la carte satellite.
- Perspective : le réentraîner sur les feux algériens (archive FIRMS + ERA5 + surfaces dNBR de `gee/2_zones_brulees_dnbr.js`).

## Indice de risque météo du jour (0–11 → 4 niveaux)

| Facteur | 0 | 1 | 2 | 3 |
| --- | --- | --- | --- | --- |
| Température max | < 25 °C | ≥ 25 | ≥ 30 | ≥ 35 |
| Humidité min | ≥ 40 % | < 40 | < 30 | < 20 |
| Vent max | < 15 km/h | ≥ 15 | ≥ 25 | ≥ 40 |
| Jours sans pluie (≥ 1 mm) | < 7 | ≥ 7 | ≥ 14 | — |

Niveaux : 0–2 faible, 3–5 moyen, 6–7 élevé, 8–11 très élevé.

## Télédétection (`gee/`)

Ouvrir https://code.earthengine.google.com, coller le script, puis **Run**.

**`1_carte_risque.js`** : superposition pondérée AHP, 5 classes.

| Facteur | Donnée | Poids |
| --- | --- | --- |
| Combustible | ESA WorldCover 10 m | 0,25 |
| Sécheresse végétale | Sentinel-2 NDMI = (B8 − B11)/(B8 + B11) | 0,25 |
| Pente | Copernicus DEM 30 m | 0,15 |
| Exposition sud | Copernicus DEM 30 m | 0,05 |
| Pression humaine | Distance au bâti (WorldCover) | 0,15 |
| Historique | NASA FIRMS depuis 2012 | 0,15 |

Sorties : PNG → `web/data/risk_tlemcen.png`, bornes à copier dans `web/config.js`.

**`2_zones_brulees_dnbr.js`** : NBR avant / après, dNBR, classes USGS, surface brûlée. PNG → `web/data/dnbr.png`.

## IA sur le téléphone et mode tour de guet

1. https://teachablemachine.withgoogle.com → Image Project → classes `feu`, `fumee`, `normal` (150 images ou plus chacune).
2. Export → lien dans `modelUrl` de `web/config.js`.
3. Le mode tour de guet analyse la caméra toutes les 2,5 s. Il alerte seul après 3 images consécutives à 85 % ou plus ; ensuite le serveur refait l'analyse (YOLOv8 ou repli) et applique le contexte.

## Nouveautés v5 : opérations de terrain

### Boussole numérique et triangulation
- **App citoyenne** : carte « 🧭 Boussole » dans Signaler (cap 0–360°, N/NE/E…, rose animée) + HUD sur l'aperçu caméra et bouton boussole sur la carte. Source : `deviceorientationabsolute` (Android) ou `webkitCompassHeading` (iOS, autorisation demandée). Sans capteur : **curseur manuel**. Case « le feu est loin de moi » : le signalement envoie `azimuth_deg`, `obs_lat`, `obs_lon`, `azimuth_src`.
- **Serveur** (`geo.triangulate`) : intersection des lignes de visée par moindres carrés dans un repère local ; rejet si lignes presque parallèles, point derrière un observateur ou > 30 km. Avec une seule visée : point provisoire à `BEARING_DEFAULT_KM` (3 km) sur la ligne. Une visée de tour (caméra) compte comme un observateur. Résultat : position, nombre de visées, dispersion en m.
- **Centre** : rose des vents sur la carte (N, vent du jour, flèche de propagation en degrés) et lignes de visée tracées.

### Tours : radar HB100, brumisation, extinction automatique (SIMULÉS)
- Capteurs : BME280 (air, humidité), MLX90614 (IR), MH-Z19B (CO₂), **HB100 10,525 GHz** (turbulence Doppler des flammes / fumée), LoRa SX1278 433 MHz (RSSI, **SNR**).
- Verdict de fusion : `confirmed` (chaleur ET CO₂), `glare` (chaleur sans CO₂ ni radar), `partial`, `normal` ; score 3/3 avec le radar.
- **Brumisation préventive** : automatique si air > 40 °C ET humidité < 20 % (s'arrête seule quand ça redescend), ou manuelle (PC, Forêts). 8 L/min.
- **Extinction automatique** : déclenchée en < 1 s (380–800 ms simulés) quand chaleur + CO₂ + radar confirment ; 150 L/min pendant 90 s ; **portée ≈ 300 m seulement** (le feu plus loin reste pour les camions / le drone).
- **Réservoir** 3000 L par tour (`water_level_pct`), bouton « Remplir ».

### Filtre anti-reflet (verre / soleil)
Point chaud ou éclat caméra avec CO₂ normal (~420 ppm) et radar calme = **pas d'alarme feu**. L'incident devient une **alerte préventive orange** pour les Forêts (« retirer le verre / inspection drone ») avec une demande automatique « glare_check ». Simulation : « 🔆 Reflet de verre (False Alarm Filter) ».

### Pneu / objet suspect (risque d'incendie criminel)
Nouveau type « عجلة سيارة / جسم مشبوه » / « Pneu / Objet suspect » avec message de sensibilisation dans l'app. Pas de sirène : classé **« Alerte Préventive - Sabotage Potentiel »** (icône 🛞), envoyé automatiquement aux **Forêts** (retrait de l'objet) et à la **Gendarmerie** (sécurisation de zone). Telegram : texte « ALERTE PRÉVENTIVE (pas de feu) ».

### Drone-in-a-Box (SIMULÉ)
`server/drones.py` : une base par tour + une à la caserne de Tlemcen. Cycle en 4 phases visibles en direct : **détection / triangulation → décollage automatique (70 km/h, compte à rebours < 5 min) → largage de 6 capsules → flux vidéo**. Départ auto pour un feu urgent confirmé par capteurs, tour ou satellite ; départ manuel « 🚁 Envoyer le drone » (PC, Forêts), « Inspection » pour une alerte préventive ; rappel. Le flux est une image de synthèse marquée « FLUX SIMULÉ ». Pour les incidents simulés, l'horloge du drone est accélérée ×10 (`DRONE_DEMO_SPEEDUP`).

### IoT & Maintenance (fiabilité et durabilité)
Onglet du centre : par nœud, batterie / production solaire, RSSI et SNR LoRa, taux de livraison, température du boîtier IP67, réservoir. **Maintenance prédictive** : panneau poussiéreux, calibration MH-Z19B, réservoir bas, marge radio faible, batterie âgée → bouton « Planifier » puis « Marquer faite ». KPI : 100 % solaire, électronique tenue jusqu'à 85 °C, maillage multi-sauts.

### Prédiction multi-sources (`/api/prediction`)
Ensemble pondéré : météo Open-Meteo 30 %, végétation NDVI/NDMI (ou couverture forestière) 20 %, FIRMS 15 %, pente / exposition 15 %, distance aux routes 10 %, modèle HELP US 10 %. Retourne un score de danger et un **« Precision Score % » qui est un indice de confiance** (couverture des sources × accord entre elles), **pas une précision mesurée**. Le modèle HELP US seul a une exactitude CV de 0,312 contre 0,303 pour la référence.

### Simulation 3D (Three.js)
Onglet « Simulation 3D » : jumeau numérique illustratif de la tour (panneau solaire, antenne LoRa, radar HB100 avec ondes, boîtier capteurs, buses), du Drone-in-a-Box, d'un feu de test et d'une boussole Nord 3D. « ▶ Lancer le scénario complet » : veille → départ de feu → détection 3/3 + azimut → brumisation → décollage → largage des capsules → feu maîtrisé et retour. Three.js r170 est servi en local (`web/vendor/three/`), donc l'onglet marche sans internet.

### Interface par agence et Rapport Post-Incendie
- **Protection Civile** : drone (envoi, phases, flux), itinéraire camion, commandes brumisation / extinction / remplissage.
- **Forêts** : prédiction et végétation, brumisation, alertes reflet et pneu, conseils de reboisement.
- **Gendarmerie** : fermetures de routes, points de contrôle, alertes de sabotage, **analyse d'origine** (premier signalement, source, visées).
- **Croissant-Rouge** : villages et écoles exposés selon le vent et la boussole, itinéraires d'évacuation, points d'aide.
- **📑 Rapport Post-Incendie** (imprimable / PDF) : chronologie complète, mesures capteurs et satellite, surface brûlée, moyens engagés (brumisation, capsules, camions, drones), recommandations de prévention et de réhabilitation.

## Nouveautés v6 : SIG des 4 wilayas, précision et écart-type

### Archive géographique et climatique (Béjaïa, Tizi Ouzou, Jijel, Bordj Bou Arreridj)
- `server/tools/import_osm.py /chemin/Extract_OSM` lit l'archive (26 fichiers : 25 GeoJSON + 1 CSV, plus `layers_config.json`) et écrit des couches compactes dans `server/data_static/gis/` : coordonnées arrondies à ~1 m, lignes et polygones simplifiés (~25 m, les petits polygones gardent leurs sommets), catégories nettoyées. Les 23 couches pèsent 18 Mo (≈ 3 Mo dans le ZIP).
- **Nettoyages faits à l'import (à corriger dans l'extraction) :** `idarat_ghabat` contenait surtout des brigades de gendarmerie (11 entités forestières gardées sur 48) ; `points_eau` contenait des bureaux de poste, distributeurs, écoles… (1274 gardées sur 1503) ; `abraj_mora9aba` mélange tours de guet et antennes (fclass `tower` d'OSM) ; `slope_deg` et `aspect_deg` étaient vides dans `meteo_dem_risk` ; `digues` est vide ; `forets_vegetation` reprend les mêmes polygones que `forets_combustibilite` (non dupliqué).
- `server/gis_manager.py` charge les couches au démarrage en arrière-plan (~2 s), les garde en mémoire avec des index numpy, et répond en 15–250 ms. Hors de l'emprise des 4 wilayas, tous les chemins de Tlemcen restent inchangés (couche locale démo, météo en ligne).

### Précision et écart-type : d'où viennent les chiffres
- **Modèle HELP US :** validation croisée stratifiée 5 plis × 10 répétitions = 50 évaluations. Exactitude **0,312 ± 0,109**, précision macro **0,307 ± 0,137**, référence naïve 0,303 ± 0,009. À ±1 écart-type, le modèle n'est pas meilleur que la référence : il reste un avis secondaire (`/api/model-info`).
- **Risque composite (`/api/risk/evaluate`)** : météo 30 %, combustibilité 25 %, sources d'ignition 20 %, relief 15 %, sécheresse 10 %. L'écart-type σ est **propagé** à partir de l'incertitude de chaque composante : dispersion des 4 points météo voisins (pondérée IDW), covariance de la régression du relief (plan des moindres carrés sur 8 altitudes), incertitude de classe de combustibilité. L'interface affiche le score, σ et l'intervalle à 68 %.
- **Précision (indice)** : ce n'est pas une exactitude mesurée sur des feux réels, mais un indice de confiance calculé. Les couches seules plafonnent à 60 % (couverture × resserrement de σ × distance à la station la plus proche) : c'est une estimation **préliminaire**. L'indice monte (**renforcé**, puis **confirmé multi-sources**) quand une tour confirme (chaleur + CO₂ + radar), quand le satellite FIRMS voit un point chaud à < 3 km, quand la position est triangulée ou quand plusieurs citoyens signalent au même endroit.
- **Ensemble multi-sources (`/api/prediction`)** : ajout de `std_pct` (dispersion pondérée des sources autour du score), `interval_68`, `precision_pct`, `precision_status` et `model_cv`.
- La pente de l'archive étant vide, le serveur calcule une **pente régionale** (grille ~10 km, très lissée) et une **rugosité du relief** (écart-type des altitudes autour du plan). Quand le MNT en ligne répond, la **pente locale** le remplace.

### Plan d'intervention par agence (`/api/dispatch/nearest`)
- **Protection Civile :** 3 unités les plus proches avec temps estimé, points d'eau, barrage pour l'écopage, base drone.
- **Forêts / APC :** conservation ou brigade forestière, commune, pistes forestières, brumisation des lisières.
- **Gendarmerie :** brigades, routes à fermer (RN), points de contrôle calculés là où les routes principales coupent le cercle de 3 km.
- **Croissant-Rouge / santé :** établissements sensibles dans 3 km triés par priorité (CRITIQUE d'abord, puis sous le vent), population estimée, direction d'évacuation contre le vent, hôpitaux.

### Après incendie : érosion et crues (`/api/postfire/erosion`)
Indice de type RUSLE : pluie sept.–déc. 2025 (R), pente (LS), sol brûlé ou végétalisé (C), avec écart-type issu des points de pluie voisins. Alerte crue éclair si pluie d'automne ≥ 120 mm et pente ≥ 3°. Cette section est ajoutée au Rapport Post-Incendie quand le feu est dans les 4 wilayas.

### Salle d'opérations
- Bouton **🗂️ Couches** : couches par thème (Intervention, Prévention et risques, Eau et réseaux, Climat et LoRa) aux couleurs de `layers_config.json`. Les couches de l'agence connectée viennent d'abord, les autres sont repliées. Boutons « Zone 4 wilayas » et « Tlemcen ». Seule la zone visible est chargée, simplifiée selon le zoom.
- Bouton **🎯** (actif par défaut) : un clic sur la carte ouvre le **diagnostic du point** : score composite ± σ, précision et statut, composantes, zone blanche GSM → LoRa, relais le plus proche, plan par agence (la vôtre ouverte), érosion après incendie.
- Simulation « 🌲 Feu en Kabylie (Yakouren) » : incident complet dans les 4 wilayas.

## Nouveautés v7 : ergonomie, position, son, LoRa saut par saut, auto-diagnostic

Rien n'a été retiré : toutes les fonctions v1 à v6 restent en place (tests de non-régression repassés).

### Application citoyen
- **Barre de navigation flottante en verre** (`web/index.html`, `style.css`, `app.js` → `moveInd()`) : flou d'arrière-plan, une lumière glisse sous l'onglet actif. Sa position est lue sur le bouton lui-même, donc juste en arabe (RTL), en français (LTR) et après une rotation de l'écran. Pas d'image ni de bibliothèque, animation CSS seulement (désactivée si « réduire les animations »).
- **Ma position, une seule valeur partout** : étape 3 du signalement → « 📡 Reprendre ma position GPS », « 🗺️ Choisir sur la grande carte », ou saisie latitude / longitude + « Appliquer » (on peut aussi coller `34.85, -1.35`). Sur la grande carte, le point bleu se glisse ; un appui sur la carte propose « 📍 C'est ma position » ou « 🔥 Signaler un feu ici ». Chaque changement met à jour le signalement, les deux cartes, le SMS (14 / 1070 + coordonnées), les encadrés hors ligne, le radar et le bandeau de risque. Une position choisie à la main est gardée 6 h sur le téléphone jusqu'à « Reprendre ma position GPS ».
- **Boussole au choix** : 💨 fumée, 🔥 feu, ➡️ avancée des flammes, 🌬️ vent (venant du). Le libellé, l'angle et la direction s'affichent sur le cadran, la boussole de la carte et la caméra. Chaque mode garde sa valeur. Fumée / feu = visée pour la triangulation (comme en v5) ; flammes et vent sont envoyés en plus (`compass_mode`, `spread_deg`, `wind_from_deg`) et affichés au centre de commandement. Bouton « vent de la météo » pour remplir le vent.
- Texte arabe : « أرسل البلاغ ».

### Carte de risque jamais vide + zone manuelle
- Sans image satellite (GEE), la carte affiche une **grille de risque** (`/api/risk/grid`) : indice SIG dans les 4 wilayas, ailleurs « estimation locale » = 35 % météo du jour (ou climatologie du mois si hors ligne) + 40 % combustible (distance à la forêt de la couche locale) + 25 % ignition (distance aux routes). La grille est gardée sur le téléphone ; **sans aucun réseau elle est recalculée sur le téléphone** avec la même formule. La source est écrite dans la légende.
- **📐 Zone** (application et centre de commandement) : deux appuis = un rectangle. Réponse (`POST /api/risk/zone`) : moyenne, **écart-type spatial entre les cellules (n-1)**, erreur-type, σ modèle moyen (zone SIG), maximum, **probabilité de risque élevé = part des cellules ≥ 50**, surface km², indice de confiance. Tout est calculé sur les cellules renvoyées avec la réponse.

### Centre de commandement
- **Son** : menu 🔊 avec interrupteur, volume, et choix des sons : sirène (feu urgent), carillon (préventif), ping + ACK (saut LoRa), jingle (début de simulation), alarme (défaut système). Boutons ▶ pour tester. Web Audio, aucun fichier son.
- **LoRa de tour en tour** : `towers.relay_chain()` cherche le chemin le plus robuste (celui dont la marge radio la plus faible est la plus grande) jusqu'à la passerelle. Chaque saut : RSSI, SNR, SF, temps d'antenne, **ACK** (trame 12 octets) et retransmission si la marge est < 8 dB. Pendant une alerte de tour, le paquet est animé saut par saut sur la carte (ralenti ×4), avec le panneau des sauts et le journal. Bouton 📡 sur chaque carte de tour pour tester la chaîne ; « ▶ rejouer » dans le certificat. Radio **simulée** (bilan de liaison réel).
- **Bandeau de simulation** : 5 phases claires (Détection → Vérification → Certification LoRa → Alerte des agences → Intervention) qui avancent avec les vrais événements du serveur.
- **3D** : barre des 7 phases sous la vue, trace du vol du drone, caméra guidée douce (rendue à l'utilisateur dès qu'il touche la vue). Toujours léger.

### Écart-type calculé sur les données (pas de chiffres inventés)
- **Surface brûlée** (satellite) : écart-type par **bootstrap** (200 rééchantillonnages avec remise des pixels FIRMS, graine fixe par feu) + intervalle à 90 %. Moins de 3 pixels : « non significatif ».
- **Capteurs des tours** : moyenne et écart-type d'échantillon des 30 dernières lectures (IR, CO₂, air, humidité). Valeurs simulées tant qu'aucun boîtier n'est installé.
- **Zone dessinée** : écart-type spatial entre cellules (ci-dessus). Les σ v6 (risque composite, modèle CV 0,312 ± 0,109) restent inchangés.

### 📟 Transmetteur d'auto-diagnostic (`server/health.py`)
Toutes les `HEALTH_INTERVAL_S` secondes (30 par défaut) le serveur se teste et envoie une **trame signée HMAC-SHA256** (`HU-HB#n|horodatage|ÉTAT|score|contrôles OK|tours OK`) au tableau de bord (puce 📟 dans l'en-tête, section détaillée dans l'onglet IoT, son si défaut).
- Mesuré réellement : latence et taille de la base, disque libre, postes connectés, tâches de fond (drones, FIRMS), services configurés et **dernier envoi réel** (Telegram, e-mail, SMS), couches SIG indexées, modèle.
- Simulé (étiqueté) : battements de chaque tour (batterie, radio, capteurs) avec codes de défaut (`WATER_LOW`, `CO2_CAL`, `R02` satellite, `S04` capteur IR figé si écart-type ≈ 0…).

## Nouveautés v8 : carte 100 % hors ligne, « ma position », rapport officiel, relais LoRa multi-sauts

1. **Carte sans internet** (`web/offline_base.js`, `web/app.js`, `web/dashboard.js`, `web/sw.js`) : quand le téléphone ou le PC n'a plus de réseau, ou que le serveur de tuiles ne répond pas, la carte bascule **automatiquement** sur un fond **dessiné localement** (canvas) : quadrillage de coordonnées, limite approximative de la wilaya de Tlemcen, côte et mer, forêts, routes principales, villes et localités, casernes et points d'eau (`web/data/tlemcen_layers.geojson`, mis en cache par le Service Worker). Toucher / glisser pour « ma position », le feu ou une zone fonctionne. Retour automatique au fond en ligne quand internet revient. La petite carte du signalement a le même fond. Le Service Worker (`helpus-v8`) garde aussi le tableau de bord, la 3D et la dernière copie des couches SIG, des tours et de la grille de risque. Limite et côte : **tracés approximatifs (démonstration)**.
2. **« Ma position » et boussole** (`web/index.html`, `web/app.js`, `web/i18n.js`) : section « 3. Ma position / position du feu » avec un encadré bleu (coordonnées + source GPS / carte / saisie) et les 4 façons de la changer (GPS, toucher-glisser, grande carte, coordonnées). Choix « 🔥 Le feu est ici » ou « 🔭 Loin : je donne sa direction » : la direction est tracée en pointillés rouges depuis ma position sur les deux cartes. Boussole : **Direction fumée / Direction feu / Direction flammes / Vent**, l'aiguille et la description changent de couleur et de texte tout de suite.
3. **Rapport officiel** (`web/dashboard.js`) : croquis refait (marges, étiquettes placées sans chevauchement, sinon numéro renvoyé sous le croquis, échelle et Nord) et **légende** : foyer, itinéraire rouge, propagation, caserne PC, points d'eau, forêts, localités sous le vent, autres agglomérations, routes, tour de guet. Marges d'impression corrigées.
4. **Relais LoRa multi-sauts** : nouvelle tour de démonstration **T-TERNY** (relais). La simulation « tour » part de Terny : **Tour 1 Terny → Tour 2 Hafir → Tour 3 Zarifet → Centre PC**, ACK à chaque saut. Sur la carte : chemin complet, tours numérotées, faisceaux lumineux animés. En 3D (`web/twin3d.js`) : 2 tours voisines + Centre PC sur le relief, paquets lumineux et ACK verts synchronisés avec la phase « 4/8 Relais LoRa multi-sauts » ; les étiquettes prennent les vrais RSSI / SF de la chaîne calculée par le serveur. Radios **simulées**. `SIM_TOWER_ID` (optionnel) change la tour de départ.

## Déploiement gratuit sur Render.com

1. Mettre le projet dans un dépôt GitHub (le `.gitignore` exclut déjà `server/.env` et la base).
2. Render → **New → Blueprint** → choisir le dépôt : `render.yaml` crée le service web `help-us` (plan gratuit, Python 3.12, `pip install -r server/requirements.txt`, démarrage `cd server && uvicorn main:app --host 0.0.0.0 --port $PORT`, contrôle de santé `/api/health`). `SECRET_KEY` est générée par Render.
3. Saisir dans Render les valeurs demandées : les 4 comptes `AUTH_*` (`identifiant:motdepasse`), `PUBLIC_URL` (l'adresse `https://help-us-xxxx.onrender.com`), et si besoin Telegram, FIRMS, Groq, Gemini. Ne jamais les écrire dans le dépôt.
4. Ouvrir l'adresse : app citoyenne sur `/`, centre de commandement sur `/dashboard.html`. Render fournit le HTTPS, donc GPS et caméra marchent sur téléphone sans tunnel.

Autres hébergeurs (Railway, Koyeb, Heroku) : le `Procfile` (`web: cd server && uvicorn main:app --host 0.0.0.0 --port ${PORT:-8000}`) suffit.

**Limites du plan gratuit :** le disque est éphémère, donc la base SQLite et les photos repartent à zéro à chaque redémarrage ou redéploiement ; le service s'endort après 15 min sans visite (≈ 1 min pour se réveiller). Ouvrez la page 2 minutes avant le passage devant le jury. Pour garder les données : disque persistant (payant) ou PC portable en local.

**Fonctionnement 24/7 :** passer le service en plan payant *Starter* (toujours allumé, à partir de 7 $/mois selon render.com en décembre 2026) et décommenter dans `render.yaml` le bloc `disk` (`/var/data`, 1 Go) et `DATA_DIR=/var/data`. La base, les photos, les missions drones et la maintenance survivent alors aux redémarrages ; le moniteur FIRMS, la fusion des capteurs, le suivi des drones (1 Hz) et Telegram tournent sans interruption.

## Sécurité

- Aucun secret dans le navigateur. Les jetons Telegram, la clé FIRMS, SMTP, la passerelle SMS, le webhook, les clés Groq / Gemini / Claude, les mots de passe des agences et `SECRET_KEY` sont dans `server/.env`, exclu par `.gitignore` et absent du ZIP.
- Mots de passe comparés en temps constant ; 10 essais de connexion / 10 min par IP ; jetons signés qui expirent ; permissions contrôlées par le serveur pour chaque statut et chaque action.
- Les citoyens ne voient que la position, le statut et la classification. Pas de photo ni de description ; le numéro d'un SMS est masqué.
- Limitations : 8 signalements / 10 min par IP, 30 messages hors réseau, photo ≤ 6 Mo, coordonnées vérifiées en Algérie, `msg_id` validé.

## Démo en direct devant le jury (7 minutes)

**Préparation :**
- `.env` avec les 4 comptes, Telegram (groupe « Secours démo » avec un membre du jury) et si possible `GROQ_API_KEY` ;
- un tunnel HTTPS ;
- le centre de commandement au vidéoprojecteur, connecté en **Protection Civile** ;
- deux téléphones avec l'app installée (A et B).

1. **Signalement citoyen (1 min).** Le téléphone A photographie une image de fumée et l'envoie. Le centre sonne, l'incident s'affiche avec l'analyse YOLOv8 / repli, la classification, le certificat de la tour, l'itinéraire et le temps d'arrivée. Telegram arrive. On clique « Équipe d'intervention envoyée » et A voit « Équipe en route ».
2. **Pas de fausse alerte (40 s).** Menu Simulation → « Barbecue ». L'incident arrive gris, sans Telegram, et le citoyen reçoit le message de sensibilisation.
3. **Satellite (1 min).** Simulation → « Détection satellite ». Le jury voit la carte, puis Telegram : **surface en ha, direction « Nord-Est 43° », intensité « élevée »**, avec la flèche de propagation sur la carte.
4. **Sans aucun réseau (1 min 30).** A et B en mode avion. A remplit un signalement (gardé), Radar → « Donner (QR »). B → « Recevoir », scanne le QR. On rallume les données de B seulement : l'incident « hors réseau » apparaît sur le centre avec ses sauts. Si le temps manque, utilisez le bouton « Simulation jury » de l'onglet Radar.
5. **Tour de guet + double vérification (45 s).** Onglet « 🗼 Capteurs des tours » : après la simulation de l'étape 1, la tour la plus proche est passée au rouge (IR > 60 °C + CO2 > 1000 ppm). Clic sur une tour de la carte → « Simuler une détection capteur ». L'alerte est certifiée et le lien LoRa 433 MHz s'affiche (RSSI, SF, ACK).
6. **Multi-agences + coordination (1 min 30).** Ouvrir un 2ᵉ onglet (ou un 2ᵉ PC) connecté en **Gendarmerie**. Depuis la Protection Civile : « 🚧 Fermeture d'un axe routier ». La Gendarmerie sonne, voit « 1 pour vous » et clique « Accepter » : la Protection Civile voit « acceptée ». La Gendarmerie voit aussi son périmètre de 3 km et ses points de contrôle ; le changement de statut lui est refusé (permission). Puis **📄 Générer Rapport Officiel** → aperçu PDF.
7. **v5 en 90 s.** Simulation → « 🧭 Triangulation » : 3 visées se croisent, le drone décolle, compte à rebours, capsules, flux simulé. Simulation → « 🔆 Reflet de verre » : alerte orange, pas de sirène. « 🛞 Pneu suspect » : Forêts + Gendarmerie notifiées. Onglets « IoT & Maintenance » puis « Simulation 3D » → ▶. Enfin **📑 Rapport Post-Incendie**.
8. **Ibo (30 s).** Question libre en darija, puis en mode avion : « راني محاصر بالنار » ou « واش هو NDVI ».
9. **v7 en 60 s.** Pendant l'étape 5, montrer le paquet LoRa qui saute de tour en tour (RSSI, ACK) et le bandeau des 5 phases ; 🔊 pour régler le son. Sur le téléphone : changer « ma position » (carte ou coordonnées) puis montrer le SMS mis à jour ; boussole en mode « vent ». Carte : 📐 Zone → moyenne ± écart-type et probabilité. Puce 📟 → transmetteur d'auto-diagnostic.

Plan B si le réseau de la salle tombe : tout tourne sur un PC portable (`localhost`) ; les 5 simulations, la carte locale de Tlemcen, l'itinéraire estimé, les capteurs, la coordination, le rapport et le moteur local d'Ibo n'ont besoin d'aucun internet.

## API

| Méthode | Chemin | Accès |
| --- | --- | --- |
| GET | `/api/health` | public |
| GET | `/api/risk?lat=&lon=`, `/api/predict-risk`, `/api/model-info` | public |
| GET | `/api/firms` | public (clé côté serveur) |
| GET | `/api/incidents`, `/api/incidents/{id}` | public (vue réduite) |
| GET | `/api/towers`, `/api/towers/nearest?lat=&lon=` | public |
| POST | `/api/reports` (multipart, `msg_id`, `azimuth_deg`, `obs_lat`, `obs_lon`, `azimuth_src`, `far`, `compass_mode`, `spread_deg`, `wind_from_deg` facultatifs ; `kind=suspect` pour un objet suspect) | public, limité |
| POST | `/api/vision/analyze` (multipart) | public, limité |
| POST | `/api/mesh/relay` (JSON : `msg_id`, `lat`, `lon`, `kind`, `hops`…) | public, limité, sans doublon |
| POST | `/api/assistant` | public, limité (30 / 5 min) |
| POST | `/api/sms/inbound?token=` | jeton de la passerelle |
| GET | `/api/auth/agencies` | public (noms, sans identifiants) |
| POST | `/api/auth/login` | identifiant + mot de passe → jeton |
| GET | `/api/auth/me` | jeton |
| GET | `/api/admin/incidents` | jeton |
| PATCH | `/api/admin/incidents/{id}` (`status`) | jeton + statut autorisé pour l'agence |
| POST | `/api/admin/incidents/{id}/actions` (`action`) | jeton + action de l'agence |
| POST | `/api/admin/simulate` (`scenario` : citizen, satellite, tower, mesh, barbecue, triangulation, glare, suspect, heatwave, kabylie) | jeton + `simulate` |
| GET | `/api/prediction?lat=&lon=&ndvi=&ndmi=` (ensemble multi-sources, écart-type, précision, CV du modèle) | public |
| GET | `/api/layers` (catalogue des 23 couches SIG, thèmes, couleurs, rôles) | public |
| GET | `/api/layers/{layer_id}?bbox=ouest,sud,est,nord&zoom=&limit=` | public |
| GET | `/api/risk/evaluate?lat=&lon=` (risque composite 0–100 ± σ, précision, LoRa) | public |
| GET | `/api/dispatch/nearest?lat=&lon=` (plan par agence) | public |
| GET | `/api/postfire/erosion?lat=&lon=&burned=` (érosion / crues, pluies 2025) | public |
| GET | `/api/risk/grid?bbox=ouest,sud,est,nord&n=` (v7 : grille de risque jamais vide, ≤ 3°, n ≤ 16) | public |
| POST | `/api/risk/zone` (`bbox` [ouest, sud, est, nord] ≤ 1°, `n`) (v7 : moyenne, écart-type spatial, probabilité) | public |
| GET | `/api/admin/health?refresh=1` (v7 : auto-diagnostic complet + trame signée) | jeton |
| GET | `/api/admin/towers/{id}/chain?notify=1` (v7 : chaîne LoRa saut par saut, `notify` l'anime pour tous les postes) | jeton |
| POST | `/api/admin/towers/{id}/misting` (`on`) · `/api/admin/towers/{id}/refill` | jeton + `misting` |
| POST | `/api/admin/towers/{id}/suppression` | jeton + `suppression` |
| GET | `/api/admin/drones` | jeton |
| POST | `/api/admin/incidents/{id}/drone` · `/api/admin/drones/{mid}/recall` | jeton + `drone_ops` |
| GET | `/api/admin/iot` | jeton (toutes les agences) |
| POST / PATCH | `/api/admin/iot/maintenance`, `/api/admin/iot/maintenance/{id}` | jeton + `iot` |
| GET | `/api/admin/incidents/{id}/postfire` (rapport post-incendie) | jeton |
| POST | `/api/admin/towers/{id}/detect` | jeton + `tower_ops` |
| GET | `/api/admin/towers/links` | jeton |
| GET | `/api/admin/towers/status` (capteurs : LoRa, BME280, MLX90614, MH-Z19B, verdict) | jeton |
| POST | `/api/admin/incidents/{id}/requests` (`kind`, `note`) | jeton + demande permise pour l'agence |
| PATCH | `/api/admin/requests/{id}` (`status` : ack, done, declined) | jeton de l'agence destinataire |
| GET | `/api/admin/requests` | jeton |
| GET | `/api/admin/photo/{nom}?token=`, `/api/admin/events?token=` (SSE : incident, log, relay, towers, drone, request, **lora**, **health**) | jeton |

## Données et licences

Archive « Extract_OSM » de l'équipe (OpenStreetMap, ODbL ; météo et relief), Sentinel-2 et Copernicus DEM (Copernicus), ESA WorldCover (CC BY 4.0), NASA FIRMS, Open-Meteo (CC BY 4.0), OpenStreetMap (ODbL), Esri (fonds World Imagery et World Dark Gray, attribution affichée), OpenTopoMap (CC-BY-SA), OSRM, Leaflet (BSD-2), qrcode-generator (MIT), Three.js r170 (MIT, `web/vendor/three/LICENSE`), Ultralytics YOLOv8 (AGPL-3.0, optionnel). Les numéros d'urgence sont à revérifier avec la Protection Civile et la Conservation des Forêts présentes à l'événement.
