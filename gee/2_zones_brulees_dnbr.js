/*******************************************************************************
 * Help Us — Cartographie d'une zone brûlée par dNBR (Sentinel-2)
 * À coller dans Google Earth Engine Code Editor.
 *
 * Étape A (RECHERCHE = true) : liste les mois avec des feux détectés par FIRMS
 *   dans la wilaya, et affiche les points chauds pour choisir un feu réel.
 * Étape B (RECHERCHE = false) : renseigner DATE_FEU et ZONE autour du feu choisi,
 *   puis calcul NBR avant / après, dNBR, classes de sévérité USGS et surface (ha).
 *
 * NBR  = (B8 − B12) / (B8 + B12)
 * dNBR = NBR_avant − NBR_après
 * Classes USGS (Key & Benson 2006) :
 *   < 0.10 non brûlé | 0.10–0.27 faible | 0.27–0.44 modéré-faible
 *   0.44–0.66 modéré-élevé | > 0.66 élevé
 ******************************************************************************/

// ---------------------------------------------------------------- Paramètres
var RECHERCHE = true;                 // true = étape A, false = étape B
var ANNEES = ['2019', '2020', '2021', '2022', '2023', '2024', '2025', '2026'];

var DATE_FEU = '2025-08-01';          // ← date du feu choisi à l'étape A
var CENTRE = [-1.43, 34.78];          // ← [lon, lat] du feu (défaut : secteur de Hafir, à ajuster)
var RAYON_M = 6000;                   // rayon de la zone d'étude autour du feu
var JOURS_FENETRE = 30;               // images avant : [feu − 30 j, feu − 1 j] ; après : [feu + 7 j, feu + 37 j]

// ------------------------------------------------------------------ AOI
var aoiFc = ee.FeatureCollection('FAO/GAUL/2015/level1')
  .filter(ee.Filter.eq('ADM0_NAME', 'Algeria'))
  .filter(ee.Filter.eq('ADM1_NAME', 'Tlemcen'));
var wilaya = aoiFc.geometry();

// ================================================================ ÉTAPE A
if (RECHERCHE) {
  Map.centerObject(wilaya, 9);
  var firms = ee.ImageCollection('FIRMS').filterBounds(wilaya).select('T21');

  // Nombre de pixels de feu (1 km) détectés au moins une fois dans le mois
  var mois = ee.List(ANNEES).map(function (a) {
    return ee.List.sequence(1, 12).map(function (m) {
      var d = ee.Date.fromYMD(ee.Number.parse(a), m, 1);
      var img = firms.filterDate(d, d.advance(1, 'month')).max().gt(0).selfMask();
      var n = ee.Algorithms.If(
        firms.filterDate(d, d.advance(1, 'month')).size().gt(0),
        img.reduceRegion({reducer: ee.Reducer.count(), geometry: wilaya, scale: 1000, maxPixels: 1e9}).get('T21'),
        0);
      return ee.Feature(null, {mois: d.format('YYYY-MM'), pixels_feu: n});
    });
  }).flatten();
  var table = ee.FeatureCollection(mois).filter(ee.Filter.gt('pixels_feu', 0));
  print('Mois avec feux détectés (FIRMS) dans la wilaya :', table);

  ANNEES.forEach(function (a) {
    var img = firms.filterDate(a + '-01-01', a + '-12-31').max().clip(wilaya);
    Map.addLayer(img, {min: 300, max: 400, palette: ['yellow', 'orange', 'red']}, 'FIRMS ' + a, a === '2025');
  });
  Map.addLayer(ee.Image().paint(aoiFc, 0, 2), {palette: ['000000']}, 'Limite wilaya');
  print('Cliquer sur un groupe de points rouges avec l\'outil Inspector pour lire les coordonnées,',
        'puis renseigner CENTRE et DATE_FEU et passer RECHERCHE = false.');
}

// ================================================================ ÉTAPE B
if (!RECHERCHE) {
  var zone = ee.Geometry.Point(CENTRE).buffer(RAYON_M);
  Map.centerObject(zone, 12);
  var feu = ee.Date(DATE_FEU);

  function prep(img) {
    var scl = img.select('SCL');
    var ok = scl.eq(4).or(scl.eq(5)).or(scl.eq(6)).or(scl.eq(7));
    return img.updateMask(ok).divide(10000);
  }
  function s2(d1, d2) {
    return ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
      .filterBounds(zone).filterDate(d1, d2)
      .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', 40))
      .map(prep);
  }
  var avantCol = s2(feu.advance(-JOURS_FENETRE, 'day'), feu.advance(-1, 'day'));
  var apresCol = s2(feu.advance(7, 'day'), feu.advance(7 + JOURS_FENETRE, 'day'));
  print('Images avant :', avantCol.size(), 'Images après :', apresCol.size());

  var avant = avantCol.median().clip(zone);
  var apres = apresCol.median().clip(zone);
  var nbrAvant = avant.normalizedDifference(['B8', 'B12']).rename('NBR_avant');
  var nbrApres = apres.normalizedDifference(['B8', 'B12']).rename('NBR_apres');
  var dnbr = nbrAvant.subtract(nbrApres).rename('dNBR');

  // Ne garder que les zones végétalisées avant le feu (NDVI avant > 0.2) et hors eau
  var ndviAvant = avant.normalizedDifference(['B8', 'B4']);
  var masque = ndviAvant.gt(0.2);
  dnbr = dnbr.updateMask(masque);

  var severite = ee.Image(0)
    .where(dnbr.gte(0.10), 1)
    .where(dnbr.gte(0.27), 2)
    .where(dnbr.gte(0.44), 3)
    .where(dnbr.gte(0.66), 4)
    .updateMask(masque)
    .rename('severite');
  var PAL = ['1a9850', 'fee08b', 'fdae61', 'f46d43', 'a50026'];
  var NOMS = ['Non brûlé', 'Faible', 'Modéré-faible', 'Modéré-élevé', 'Élevé'];

  Map.addLayer(avant, {bands: ['B12', 'B8', 'B4'], min: 0, max: 0.4}, 'Avant (fausses couleurs SWIR)');
  Map.addLayer(apres, {bands: ['B12', 'B8', 'B4'], min: 0, max: 0.4}, 'Après (fausses couleurs SWIR)');
  Map.addLayer(dnbr, {min: -0.1, max: 0.8, palette: ['green', 'yellow', 'red', 'purple']}, 'dNBR', false);
  Map.addLayer(severite.updateMask(severite.gt(0)), {min: 0, max: 4, palette: PAL}, 'Sévérité (USGS)');

  // Surface brûlée (ha) par classe
  var surfaces = ee.Image.pixelArea().divide(10000).addBands(severite)
    .reduceRegion({
      reducer: ee.Reducer.sum().group({groupField: 1, groupName: 'classe'}),
      geometry: zone, scale: 20, maxPixels: 1e10
    });
  print('Surface (ha) par classe (0 non brûlé … 4 élevé) :', surfaces);
  var brule = ee.Image.pixelArea().divide(10000).updateMask(severite.gte(1))
    .reduceRegion({reducer: ee.Reducer.sum(), geometry: zone, scale: 20, maxPixels: 1e10});
  print('Surface brûlée totale (ha) :', brule.get('area'));

  // Légende
  var leg = ui.Panel({style: {position: 'bottom-left', padding: '8px'}});
  leg.add(ui.Label('Sévérité du feu (dNBR)', {fontWeight: 'bold'}));
  NOMS.forEach(function (n, i) {
    leg.add(ui.Panel([
      ui.Label('', {backgroundColor: '#' + PAL[i], padding: '8px', margin: '0 6px 4px 0'}),
      ui.Label(n, {margin: '0 0 4px 0'})
    ], ui.Panel.Layout.Flow('horizontal')));
  });
  Map.add(leg);

  // PNG pour l'app + slides, et GeoTIFF
  var b = zone.bounds();
  print('PNG sévérité :', severite.updateMask(severite.gt(0))
    .visualize({min: 0, max: 4, palette: PAL}).getThumbURL({region: b, dimensions: 1500, format: 'png'}));
  print('PNG avant / après (slides) :',
    avant.visualize({bands: ['B12', 'B8', 'B4'], min: 0, max: 0.4}).getThumbURL({region: b, dimensions: 1000}),
    apres.visualize({bands: ['B12', 'B8', 'B4'], min: 0, max: 0.4}).getThumbURL({region: b, dimensions: 1000}));
  print('Bornes pour Leaflet :', b.coordinates().get(0));

  Export.image.toDrive({
    image: dnbr.addBands(severite).toFloat(),
    description: 'HelpUs_dNBR_' + DATE_FEU,
    folder: 'HelpUs', region: b, scale: 20, maxPixels: 1e10
  });
}
