/*******************************************************************************
 * Help Us — Carte de sensibilité aux feux de forêt (wilaya de Tlemcen)
 * À coller dans Google Earth Engine Code Editor : https://code.earthengine.google.com
 *
 * Méthode : superposition pondérée (AHP) de 6 facteurs normalisés entre 0 et 1.
 *   - Combustible        : ESA WorldCover 10 m
 *   - Sécheresse végétale : Sentinel-2 NDMI (et NDVI pour l'affichage)
 *   - Pente               : Copernicus DEM GLO-30
 *   - Exposition (sud)    : Copernicus DEM GLO-30
 *   - Pression humaine    : distance au bâti (WorldCover classe 50)
 *   - Historique des feux : NASA FIRMS (MODIS) 2012 → aujourd'hui
 * La météo du jour (Open-Meteo) est appliquée ensuite par le serveur :
 *   risque du jour = sensibilité (cette carte) × facteur météo.
 *
 * Sorties :
 *   1. Couches affichées sur la carte du Code Editor
 *   2. Lien PNG (console) à enregistrer dans web/data/risk_tlemcen.png
 *   3. Bornes de l'image (console) à copier dans web/config.js
 *   4. Surface (ha) par classe de risque
 *   5. Export GeoTIFF 30 m vers Google Drive (onglet Tasks → Run)
 ******************************************************************************/

// ---------------------------------------------------------------- Paramètres
var WILAYA = 'Tlemcen';
var JOURS_S2 = 45;              // fenêtre d'images Sentinel-2 (jours avant aujourd'hui)
var MAX_NUAGES = 30;            // % de nuages max par image
var POIDS = {                   // somme = 1 (à justifier devant le jury : AHP)
  combustible: 0.25,
  secheresse:  0.25,
  pente:       0.15,
  exposition:  0.05,
  humain:      0.15,
  historique:  0.15
};

// ------------------------------------------------------- Zone d'étude (AOI)
// Si l'asset FAO/GAUL renvoie une erreur, remplacer aoiFc par
// ee.FeatureCollection([ee.Feature(ee.Geometry.Rectangle([-2.25, 34.10, -0.85, 35.30]))])
var wilayas = ee.FeatureCollection('FAO/GAUL/2015/level1')
  .filter(ee.Filter.eq('ADM0_NAME', 'Algeria'));
var aoiFc = wilayas.filter(ee.Filter.eq('ADM1_NAME', WILAYA));
// Secours si le nom n'est pas trouvé : rectangle autour de la wilaya
var aoi = ee.Geometry(ee.Algorithms.If(
  aoiFc.size().gt(0),
  aoiFc.geometry(),
  ee.Geometry.Rectangle([-2.25, 34.10, -0.85, 35.30])
));
Map.centerObject(aoi, 9);

// ------------------------------------------------ 1. Combustible (WorldCover)
// 10 arbres, 20 arbustes/maquis, 30 herbacé, 40 cultures, 50 bâti, 60 nu, 80 eau
var wc = ee.ImageCollection('ESA/WorldCover/v200').first().select('Map').clip(aoi);
var combustible = wc.remap(
  [10,  20,  30,  40,  50, 60, 70, 80, 90, 95, 100],
  [1.0, 0.9, 0.7, 0.4, 0,  0,  0,  0,  0.3, 0, 0.2]
).rename('combustible');
var vegetation = combustible.gt(0);   // masque : pas de végétation → pas de risque

// ---------------------------------------- 2. Sécheresse végétale (Sentinel-2)
function masqueNuages(img) {
  var scl = img.select('SCL');
  // garder végétation(4), sol nu(5), eau(6), non classé(7)
  var ok = scl.eq(4).or(scl.eq(5)).or(scl.eq(6)).or(scl.eq(7));
  return img.updateMask(ok).divide(10000)
    .copyProperties(img, ['system:time_start']);
}
var fin = ee.Date(Date.now());
var debut = fin.advance(-JOURS_S2, 'day');
var s2 = ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
  .filterBounds(aoi)
  .filterDate(debut, fin)
  .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', MAX_NUAGES))
  .map(masqueNuages);
print('Images Sentinel-2 utilisées :', s2.size());

var composite = s2.median().clip(aoi);
var ndvi = composite.normalizedDifference(['B8', 'B4']).rename('NDVI');   // vigueur
var ndmi = composite.normalizedDifference(['B8', 'B11']).rename('NDMI');  // humidité
// NDMI 0.4 (humide) → 0 ; NDMI -0.2 (très sec) → 1
var secheresse = ee.Image(0.4).subtract(ndmi).divide(0.6).clamp(0, 1).rename('secheresse');

// ------------------------------------------------ 3–4. Relief (Copernicus DEM)
var dem = ee.ImageCollection('COPERNICUS/DEM/GLO30').filterBounds(aoi)
  .select('DEM').mosaic().setDefaultProjection('EPSG:4326', null, 30).clip(aoi);
var pente = ee.Terrain.slope(dem);                        // degrés
var penteScore = pente.divide(35).clamp(0, 1).rename('pente');   // ≥ 35° → 1
var aspect = ee.Terrain.aspect(dem);                      // 0 = nord, 180 = sud
var expoScore = ee.Image(1).subtract(aspect.multiply(Math.PI / 180).cos())
  .divide(2).rename('exposition');                        // sud → 1, nord → 0

// ------------------------------------- 5. Pression humaine (distance au bâti)
var bati = wc.eq(50);
// distance en mètres jusqu'au pixel bâti le plus proche (au-delà de 3 km → 3000)
var distBati = bati.selfMask().distance(ee.Kernel.euclidean(3000, 'meters')).unmask(3000);
// 0 m → 1 ; ≥ 3 km → 0
var humain = ee.Image(1).subtract(distBati.divide(3000)).clamp(0, 1).rename('humain');

// --------------------------------------------- 6. Historique (NASA FIRMS)
var firms = ee.ImageCollection('FIRMS')
  .filterBounds(aoi)
  .filterDate('2012-01-01', fin)
  .select('T21');
var joursFeu = firms.map(function (i) { return i.gt(0).unmask(0); }).sum().clip(aoi);
// lissage spatial : un ancien feu rend le voisinage sensible
var historique = joursFeu.focalMax({radius: 1500, units: 'meters'})
  .divide(5).clamp(0, 1).rename('historique');           // ≥ 5 jours de feu → 1

// ---------------------------------------------------------- Combinaison AHP
var sensibilite = combustible.multiply(POIDS.combustible)
  .add(secheresse.unmask(0.5).multiply(POIDS.secheresse))
  .add(penteScore.multiply(POIDS.pente))
  .add(expoScore.multiply(POIDS.exposition))
  .add(humain.multiply(POIDS.humain))
  .add(historique.unmask(0).multiply(POIDS.historique))
  .updateMask(vegetation)
  .rename('sensibilite');

// 5 classes : 1 très faible … 5 très élevé
var classes = ee.Image(1)
  .where(sensibilite.gte(0.30), 2)
  .where(sensibilite.gte(0.45), 3)
  .where(sensibilite.gte(0.60), 4)
  .where(sensibilite.gte(0.72), 5)
  .updateMask(vegetation)
  .rename('classe');

// ------------------------------------------------------------- Affichage
var PALETTE = ['1a9850', '91cf60', 'fee08b', 'fc8d59', 'd73027'];
Map.addLayer(composite, {bands: ['B4', 'B3', 'B2'], min: 0, max: 0.3}, 'Sentinel-2 couleurs naturelles', false);
Map.addLayer(ndvi, {min: 0, max: 0.8, palette: ['brown', 'yellow', 'green']}, 'NDVI', false);
Map.addLayer(ndmi, {min: -0.2, max: 0.4, palette: ['red', 'yellow', 'blue']}, 'NDMI (humidité)', false);
Map.addLayer(pente, {min: 0, max: 40}, 'Pente (°)', false);
Map.addLayer(joursFeu.selfMask(), {min: 1, max: 5, palette: ['orange', 'red']}, 'Historique FIRMS', false);
Map.addLayer(sensibilite, {min: 0.2, max: 0.85, palette: PALETTE}, 'Sensibilité (continue)', false);
Map.addLayer(classes, {min: 1, max: 5, palette: PALETTE}, 'Risque (5 classes)');
Map.addLayer(ee.Image().paint(aoiFc, 0, 2), {palette: ['000000']}, 'Limite wilaya');

// Légende
var legende = ui.Panel({style: {position: 'bottom-left', padding: '8px'}});
legende.add(ui.Label('Risque de feu', {fontWeight: 'bold'}));
['Très faible', 'Faible', 'Moyen', 'Élevé', 'Très élevé'].forEach(function (nom, i) {
  legende.add(ui.Panel([
    ui.Label('', {backgroundColor: '#' + PALETTE[i], padding: '8px', margin: '0 6px 4px 0'}),
    ui.Label(nom, {margin: '0 0 4px 0'})
  ], ui.Panel.Layout.Flow('horizontal')));
});
Map.add(legende);

// ---------------------------------------------- Surface (ha) par classe
var surfaces = ee.Image.pixelArea().divide(10000).addBands(classes)
  .reduceRegion({
    reducer: ee.Reducer.sum().group({groupField: 1, groupName: 'classe'}),
    geometry: aoi, scale: 30, maxPixels: 1e10, bestEffort: true
  });
print('Surface (ha) par classe de risque :', surfaces);

// ------------------------------------------- PNG pour l'application web
// Ouvrir le lien imprimé, enregistrer l'image sous web/data/risk_tlemcen.png,
// et copier les bornes dans web/config.js (RISK_OVERLAY.bounds).
var bornes = aoi.bounds();
var png = classes.visualize({min: 1, max: 5, palette: PALETTE, opacity: 0.75});
print('PNG risque (clic droit → enregistrer) :', png.getThumbURL({
  region: bornes, dimensions: 2048, format: 'png', crs: 'EPSG:4326'
}));
print('Bornes [[sud, ouest], [nord, est]] pour Leaflet :',
  bornes.coordinates().get(0));

// ------------------------------------------------ Export GeoTIFF (Drive)
Export.image.toDrive({
  image: classes.toByte(),
  description: 'HelpUs_risque_Tlemcen',
  folder: 'HelpUs',
  region: bornes,
  scale: 30,
  crs: 'EPSG:4326',
  maxPixels: 1e10
});
