// Help Us — Simulation 3D (jumeau numérique ILLUSTRATIF, Three.js r170, licence MIT)
// Modèle pédagogique : tour solaire avec panneau, antenne LoRa 433 MHz, radar HB100,
// boîtier capteurs (BME280 / MLX90614 / MH-Z19B), buses de brumisation, Drone-in-a-Box,
// feu de test, largage de capsules et boussole Nord 3D. Aucune donnée réelle n'est affichée ici.
import * as THREE from "three";
import { OrbitControls } from "three/addons/OrbitControls.js";

const S = {
  inited: false, running: false, raf: 0, container: null,
  renderer: null, scene: null, camera: null, controls: null, clock: new THREE.Clock(),
  t0: -1, onStep: null, stepIdx: -1,
  autoCam: false, camFocus: null,           // v7: gentle guided camera during the scenario
};
const DURATION = 34;                          // scenario length (s), used by the phase bar

const FIRE_POS = new THREE.Vector3(14, 0, -10);
const TOWER_POS = new THREE.Vector3(0, 0, 0);
const BOX_POS = new THREE.Vector3(-4, 0, 3);
// v8: neighbouring watchtowers of the LoRa mesh, placed on the relief (illustrative positions)
const RELAYS = [
  { x: -20, z: -16, name: "Tour 2", h: 9 },
  { x: -9, z: -37, name: "Tour 3", h: 9 },
  { x: 17, z: -46, name: "Centre PC", gw: true },
];
const LORA_T0 = 5.0, HOP_S = 1.0, ACK_S = 0.45, HOP_GAP = 1.55;   // hop timing in the scenario (s)
function groundY(x, z) {     // same relief as the terrain mesh
  const d = Math.hypot(x, z);
  return d < 8 ? 0 : Math.sin(x * 0.12) * Math.cos(z * 0.1) * 1.2 + Math.max(0, (d - 40) * 0.12);
}

// ---------- helpers ----------
function textSprite(text, color = "#ffffff", bg = "rgba(13,27,42,.75)", size = 1.6) {
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d");
  const fs = 44;
  ctx.font = `bold ${fs}px system-ui, sans-serif`;
  const w = Math.ceil(ctx.measureText(text).width) + 28;
  c.width = w; c.height = fs + 24;
  ctx.font = `bold ${fs}px system-ui, sans-serif`;
  if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, c.width, c.height); }
  ctx.fillStyle = color; ctx.textBaseline = "middle"; ctx.fillText(text, 14, c.height / 2 + 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
  sp.scale.set(size * c.width / c.height, size, 1);
  return sp;
}

function dotTexture() {
  const c = document.createElement("canvas"); c.width = c.height = 64;
  const g = c.getContext("2d");
  const grd = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grd.addColorStop(0, "rgba(255,255,255,1)"); grd.addColorStop(0.4, "rgba(255,255,255,.6)"); grd.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = grd; g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c); return t;
}

function particles(n, color, size, additive = true) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  const mat = new THREE.PointsMaterial({
    color, size, map: S.dot, transparent: true, depthWrite: false,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending, opacity: 0.9,
  });
  const p = new THREE.Points(geo, mat);
  p.userData.life = new Float32Array(n);
  p.userData.vel = new Float32Array(n * 3);
  p.frustumCulled = false;
  return p;
}

// ---------- scene ----------
const W = {}; // world objects

function build() {
  const scene = S.scene;
  scene.background = new THREE.Color(0x0d1b2a);
  scene.fog = new THREE.Fog(0x0d1b2a, 85, 175);

  scene.add(new THREE.HemisphereLight(0xbfd8ff, 0x2b3a1e, 0.9));
  const sun = new THREE.DirectionalLight(0xfff1d6, 1.4);
  sun.position.set(30, 40, 20); scene.add(sun);

  // terrain (légère ondulation)
  const tg = new THREE.PlaneGeometry(120, 120, 60, 60);
  tg.rotateX(-Math.PI / 2);
  const pos = tg.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    const d = Math.hypot(x, z);
    pos.setY(i, d < 8 ? 0 : Math.sin(x * 0.12) * Math.cos(z * 0.1) * 1.2 + Math.max(0, (d - 40) * 0.12));
  }
  tg.computeVertexNormals();
  const ground = new THREE.Mesh(tg, new THREE.MeshLambertMaterial({ color: 0x3d5a2a }));
  scene.add(ground);

  // forêt (cônes) — pas d'arbre sur la tour / le box / le feu
  const trunk = new THREE.CylinderGeometry(0.15, 0.2, 1, 6);
  const crown = new THREE.ConeGeometry(1, 2.6, 7);
  const tMat = new THREE.MeshLambertMaterial({ color: 0x5b3a1e });
  const cMat = new THREE.MeshLambertMaterial({ color: 0x2f6b34 });
  const cMat2 = new THREE.MeshLambertMaterial({ color: 0x3f7d3a });
  W.trees = [];
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 260; i++) {
    const x = (rnd() - 0.5) * 100, z = (rnd() - 0.5) * 100;
    if (Math.hypot(x, z) < 6 || Math.hypot(x - BOX_POS.x, z - BOX_POS.z) < 3) continue;
    if (RELAYS.some((r) => Math.hypot(x - r.x, z - r.z) < (r.gw ? 6 : 3.5))) continue;
    const s = 0.7 + rnd() * 0.8;
    const g = new THREE.Group();
    const tr = new THREE.Mesh(trunk, tMat); tr.position.y = 0.5; g.add(tr);
    const cr = new THREE.Mesh(crown, rnd() > 0.5 ? cMat : cMat2); cr.position.y = 2.1; g.add(cr);
    g.position.set(x, 0, z); g.scale.setScalar(s);
    scene.add(g);
    W.trees.push({ g, cr, d: Math.hypot(x - FIRE_POS.x, z - FIRE_POS.z) });
  }

  // ---- tour treillis
  const tower = new THREE.Group();
  const steel = new THREE.MeshStandardMaterial({ color: 0xb8c4cc, metalness: 0.6, roughness: 0.4 });
  const H = 12;
  const legs = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  legs.forEach(([x, z]) => {
    const l = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, H, 6), steel);
    l.position.set(x * 0.9, H / 2, z * 0.9); tower.add(l);
  });
  for (let y = 1; y < H; y += 1.5) {
    for (let k = 0; k < 4; k++) {
      const a = legs[k], b = legs[(k + 1) % 4];
      const len = Math.hypot((b[0] - a[0]) * 0.9, (b[1] - a[1]) * 0.9, 1.5);
      const br = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, len, 4), steel);
      const p1 = new THREE.Vector3(a[0] * 0.9, y, a[1] * 0.9), p2 = new THREE.Vector3(b[0] * 0.9, y + 1.5, b[1] * 0.9);
      br.position.copy(p1).add(p2).multiplyScalar(0.5);
      br.lookAt(p2); br.rotateX(Math.PI / 2);
      tower.add(br);
    }
  }
  const deck = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.15, 2.6), steel);
  deck.position.y = H; tower.add(deck);

  // panneau solaire
  const panel = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.06, 1.5),
    new THREE.MeshStandardMaterial({ color: 0x1b3a8a, metalness: 0.3, roughness: 0.2, emissive: 0x061230 }));
  panel.position.set(0, H + 1.0, 1.1); panel.rotation.x = -0.6; tower.add(panel);
  const pmast = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1, 6), steel);
  pmast.position.set(0, H + 0.5, 1.0); tower.add(pmast);

  // antenne LoRa 433 MHz
  const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.05, 3.2, 6), new THREE.MeshStandardMaterial({ color: 0x222222 }));
  ant.position.set(0.9, H + 1.6, -0.9); tower.add(ant);
  W.antTip = new THREE.Mesh(new THREE.SphereGeometry(0.12, 10, 10), new THREE.MeshBasicMaterial({ color: 0x4cc9f0 }));
  W.antTip.position.set(0.9, H + 3.25, -0.9); tower.add(W.antTip);

  // radar HB100 (boîtier + face émettrice orientée vers la forêt)
  const radar = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.6, 0.25), new THREE.MeshStandardMaterial({ color: 0xd9d9d9 }));
  radar.position.set(0.6, H + 0.45, -1.2); tower.add(radar);
  W.radarOrigin = new THREE.Vector3(0.6, H + 0.45, -1.3);

  // boîtier capteurs IP67
  const box = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.9, 0.5), new THREE.MeshStandardMaterial({ color: 0xf1faee }));
  box.position.set(-0.7, H + 0.55, -0.9); tower.add(box);
  W.led = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 8), new THREE.MeshBasicMaterial({ color: 0x2a9d8f }));
  W.led.position.set(-0.7, H + 0.8, -1.17); tower.add(W.led);

  // caméra thermique (petit cylindre)
  const cam = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 0.5, 10), new THREE.MeshStandardMaterial({ color: 0x333333 }));
  cam.rotation.x = Math.PI / 2; cam.position.set(-1.1, H + 0.3, -1.3); tower.add(cam);

  // réservoir d'eau au pied + buses
  const tank = new THREE.Mesh(new THREE.CylinderGeometry(1.2, 1.2, 2, 18), new THREE.MeshStandardMaterial({ color: 0x457b9d }));
  tank.position.set(2.6, 1, 1.2); tower.add(tank);
  W.nozzles = [];
  for (let k = 0; k < 4; k++) {
    const a = k * Math.PI / 2 + Math.PI / 4;
    const nz = new THREE.Mesh(new THREE.ConeGeometry(0.12, 0.3, 8), new THREE.MeshStandardMaterial({ color: 0x8ecae6 }));
    nz.position.set(Math.cos(a) * 1.4, H - 0.2, Math.sin(a) * 1.4); nz.rotation.z = Math.PI;
    tower.add(nz); W.nozzles.push(nz.position.clone());
  }
  tower.position.copy(TOWER_POS);
  scene.add(tower);
  const tl = textSprite("Tour Help Us (SIMULÉE)", "#ffffff", "rgba(29,53,87,.85)", 1.1);
  tl.position.set(0, H + 5, 0); scene.add(tl);

  // ---- Drone-in-a-Box
  const dbox = new THREE.Group();
  const base = new THREE.Mesh(new THREE.BoxGeometry(2.4, 1, 2.4), new THREE.MeshStandardMaterial({ color: 0x1d3557 }));
  base.position.y = 0.5; dbox.add(base);
  W.lidL = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.1, 2.4), new THREE.MeshStandardMaterial({ color: 0xe63946 }));
  W.lidR = W.lidL.clone();
  W.lidL.geometry = W.lidL.geometry.clone(); W.lidL.geometry.translate(0.6, 0, 0);
  W.lidR.geometry = W.lidR.geometry.clone(); W.lidR.geometry.translate(-0.6, 0, 0);
  W.lidL.position.set(-1.2, 1.05, 0); W.lidR.position.set(1.2, 1.05, 0);
  dbox.add(W.lidL, W.lidR);
  dbox.position.copy(BOX_POS); scene.add(dbox);
  const bl = textSprite("Drone-in-a-Box", "#ffffff", "rgba(230,57,70,.85)", 0.8);
  bl.position.set(BOX_POS.x, 2.6, BOX_POS.z); scene.add(bl);

  // drone (quadrirotor)
  const drone = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.2, 0.7), new THREE.MeshStandardMaterial({ color: 0xf1faee }));
  drone.add(body);
  W.rotors = [];
  [[1, 1], [1, -1], [-1, 1], [-1, -1]].forEach(([x, z]) => {
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.05, 0.08), new THREE.MeshStandardMaterial({ color: 0x333333 }));
    arm.position.set(x * 0.35, 0, z * 0.35); arm.rotation.y = Math.atan2(z, x) * -1; drone.add(arm);
    const r = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 0.02, 14),
      new THREE.MeshBasicMaterial({ color: 0x999999, transparent: true, opacity: 0.5 }));
    r.position.set(x * 0.7, 0.1, z * 0.7); drone.add(r); W.rotors.push(r);
  });
  const pod = new THREE.Mesh(new THREE.SphereGeometry(0.2, 10, 10), new THREE.MeshStandardMaterial({ color: 0xffb703 }));
  pod.position.y = -0.2; drone.add(pod);
  W.drone = drone; scene.add(drone);
  // v7: trail of the drone flight
  W.trailMax = 90; W.trailN = 0;
  const trailGeo = new THREE.BufferGeometry();
  trailGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(W.trailMax * 3), 3));
  trailGeo.setDrawRange(0, 0);
  W.trail = new THREE.Line(trailGeo, new THREE.LineBasicMaterial({ color: 0x4cc9f0, transparent: true, opacity: 0.75 }));
  W.trail.frustumCulled = false;
  scene.add(W.trail);

  // ---- feu de test
  S.dot = dotTexture();
  W.fire = particles(500, 0xff7b00, 0.9);
  W.smoke = particles(260, 0x666666, 2.4, false);
  W.smoke.material.opacity = 0.35;
  W.fireLight = new THREE.PointLight(0xff6a00, 0, 30);
  W.fireLight.position.copy(FIRE_POS).setY(2);
  W.spray = particles(500, 0x9ad1ff, 0.35);
  W.capsules = [];
  scene.add(W.fire, W.smoke, W.fireLight, W.spray);
  W.fireLabel = textSprite("🔥 Feu de test (simulé)", "#ffd166", "rgba(0,0,0,.6)", 0.9);
  W.fireLabel.position.copy(FIRE_POS).setY(6); W.fireLabel.visible = false; scene.add(W.fireLabel);

  // ondes radar
  W.waves = [];
  for (let i = 0; i < 4; i++) {
    const m = new THREE.Mesh(new THREE.TorusGeometry(1, 0.05, 6, 48),
      new THREE.MeshBasicMaterial({ color: 0x4cc9f0, transparent: true, opacity: 0.0 }));
    m.userData.phase = i / 4; scene.add(m); W.waves.push(m);
  }

  // impulsions LoRa (anneaux horizontaux autour de l'antenne)
  W.lora = [];
  for (let i = 0; i < 3; i++) {
    const m = new THREE.Mesh(new THREE.RingGeometry(0.9, 1, 40),
      new THREE.MeshBasicMaterial({ color: 0x4cc9f0, transparent: true, opacity: 0, side: THREE.DoubleSide }));
    m.rotation.x = -Math.PI / 2; m.position.set(0.9, H + 3.25, -0.9); m.userData.phase = i / 3;
    scene.add(m); W.lora.push(m);
  }

  // ---- boussole Nord 3D (Nord = -Z dans cette scène)
  const comp = new THREE.Group();
  const ring = new THREE.Mesh(new THREE.RingGeometry(2.6, 3, 48), new THREE.MeshBasicMaterial({ color: 0xf1faee, side: THREE.DoubleSide }));
  ring.rotation.x = -Math.PI / 2; comp.add(ring);
  const needleN = new THREE.Mesh(new THREE.ConeGeometry(0.45, 2.4, 4), new THREE.MeshBasicMaterial({ color: 0xe63946 }));
  needleN.rotation.x = -Math.PI / 2; needleN.position.set(0, 0.3, -1.2); comp.add(needleN);
  const needleS = new THREE.Mesh(new THREE.ConeGeometry(0.45, 2.4, 4), new THREE.MeshBasicMaterial({ color: 0xf1faee }));
  needleS.rotation.x = Math.PI / 2; needleS.position.set(0, 0.3, 1.2); comp.add(needleS);
  [["N", 0, -4, "#e63946"], ["E", 4, 0, "#ffffff"], ["S", 0, 4, "#ffffff"], ["O", -4, 0, "#ffffff"]].forEach(([t, x, z, c]) => {
    const s = textSprite(t, c, null, 1.4); s.position.set(x, 1, z); comp.add(s);
  });
  comp.position.set(-18, 0.2, 16); scene.add(comp);
  W.compass = comp;

  // flèche du vent (du Sud-Ouest vers le Nord-Est, illustrative)
  const wind = new THREE.ArrowHelper(new THREE.Vector3(1, 0, -1).normalize(), new THREE.Vector3(-22, 6, 22), 8, 0x8ecae6, 1.6, 0.9);
  scene.add(wind);
  const wl = textSprite("Vent SO → NE (illustratif)", "#8ecae6", "rgba(0,0,0,.5)", 0.8);
  wl.position.set(-17, 8, 18); scene.add(wl);

  // ligne de visée tour → feu (azimut)
  const lg = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, H, 0), FIRE_POS.clone().setY(1)]);
  W.bearing = new THREE.Line(lg, new THREE.LineDashedMaterial({ color: 0xffd166, dashSize: 0.8, gapSize: 0.5 }));
  W.bearing.computeLineDistances(); W.bearing.visible = false; scene.add(W.bearing);
  const az = (Math.atan2(FIRE_POS.x, -FIRE_POS.z) * 180 / Math.PI + 360) % 360;
  W.bearingLabel = textSprite(`Azimut ${az.toFixed(0)}° (NE)`, "#ffd166", "rgba(0,0,0,.6)", 0.8);
  W.bearingLabel.position.set(FIRE_POS.x / 2, H / 2 + 2, FIRE_POS.z / 2); W.bearingLabel.visible = false; scene.add(W.bearingLabel);

  buildMesh(scene, steel, H);
  resetState();
}

// ---------- v8: LoRa multi-hop mesh: Tour 1 (main) → Tour 2 → Tour 3 → Centre PC ----------
function buildMesh(scene, steel, H) {
  const tips = [new THREE.Vector3(0.9, H + 3.25, -0.9)];          // antenna of the main tower (Tour 1)
  W.relayTips = []; W.relayLabels = [];
  RELAYS.forEach((r, k) => {
    const y0 = groundY(r.x, r.z);
    const g = new THREE.Group();
    let tipY;
    if (r.gw) {
      const bld = new THREE.Mesh(new THREE.BoxGeometry(6, 3, 4), new THREE.MeshStandardMaterial({ color: 0xe9ecef }));
      bld.position.y = 1.5; g.add(bld);
      const roof = new THREE.Mesh(new THREE.BoxGeometry(6.3, 0.3, 4.3), new THREE.MeshStandardMaterial({ color: 0xe63946 }));
      roof.position.y = 3.15; g.add(roof);
      const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.15, 7, 8), steel);
      mast.position.set(1.8, 6.5, 0); g.add(mast);
      const dish = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 10, 0, Math.PI * 2, 0, Math.PI / 2),
        new THREE.MeshStandardMaterial({ color: 0xf8f9fa, side: THREE.DoubleSide }));
      dish.rotation.x = Math.PI * 0.6; dish.position.set(-1.4, 4.2, 0); g.add(dish);
      tipY = 10;
    } else {
      const h = r.h;
      [[-0.7, -0.7], [0.7, -0.7], [0.7, 0.7], [-0.7, 0.7]].forEach(([x, z]) => {
        const l = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.12, h, 6), steel);
        l.position.set(x * 0.8, h / 2, z * 0.8); g.add(l);
      });
      const deck = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.25, 2.2), new THREE.MeshStandardMaterial({ color: 0x6c757d }));
      deck.position.y = h; g.add(deck);
      const pnl = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.06, 1), new THREE.MeshStandardMaterial({ color: 0x1d3557, metalness: 0.3 }));
      pnl.position.set(0, h + 0.7, 0.7); pnl.rotation.x = -0.6; g.add(pnl);
      const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 2.6, 6), steel);
      ant.position.set(0.6, h + 1.4, -0.6); g.add(ant);
      tipY = h + 2.7;
    }
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.28, 10, 10), new THREE.MeshBasicMaterial({ color: 0x4cc9f0 }));
    tip.position.set(r.gw ? 1.8 : 0.6, tipY, r.gw ? 0 : -0.6); g.add(tip);
    g.position.set(r.x, y0, r.z); scene.add(g);
    const wtip = new THREE.Vector3(r.x + tip.position.x, y0 + tipY, r.z + tip.position.z);
    tips.push(wtip); W.relayTips.push(tip);
    const lab = textSprite(r.gw ? "Centre PC (passerelle LoRa)" : `${r.name} (relais, SIMULÉE)`, "#ffffff", r.gw ? "rgba(180,83,9,.85)" : "rgba(8,47,73,.85)", 1.3);
    lab.position.set(r.x, y0 + tipY + 2.2, r.z); scene.add(lab); W.relayLabels.push(lab);
  });
  const t1 = textSprite("Tour 1 (détection)", "#cffafe", "rgba(8,47,73,.85)", 1.1);
  t1.position.set(0, H + 7, 0); scene.add(t1);
  // one arc per hop: faint permanent link + bright beam while the packet flies
  W.hops = [];
  for (let i = 0; i < tips.length - 1; i++) {
    const a = tips[i], b = tips[i + 1];
    const mid = a.clone().lerp(b, 0.5); mid.y += 3 + a.distanceTo(b) * 0.12;
    const curve = new THREE.QuadraticBezierCurve3(a, mid, b);
    const pts = curve.getPoints(48);
    const base = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineDashedMaterial({ color: 0x4cc9f0, dashSize: 0.6, gapSize: 0.6, transparent: true, opacity: 0.3 }));
    base.computeLineDistances(); scene.add(base);
    const beam = new THREE.Mesh(new THREE.TubeGeometry(curve, 48, 0.12, 6, false),
      new THREE.MeshBasicMaterial({ color: 0x67e8f9, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
    scene.add(beam);
    const pk = new THREE.Sprite(new THREE.SpriteMaterial({ map: S.dot, color: 0x9bf6ff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    pk.scale.setScalar(2.4); pk.visible = false; scene.add(pk);
    const ack = new THREE.Sprite(new THREE.SpriteMaterial({ map: S.dot, color: 0x4ade80, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
    ack.scale.setScalar(1.4); ack.visible = false; scene.add(ack);
    const lab = textSprite(`Saut ${i + 1} · ACK ✓`, "#bbf7d0", "rgba(5,46,22,.8)", 1.0);
    lab.position.copy(mid).add(new THREE.Vector3(0, 1.4, 0)); lab.visible = false; scene.add(lab);
    W.hops.push({ curve, base, beam, pk, ack, lab, mid });
  }
  W.gwOk = textSprite("✅ Alerte reçue au Centre PC (simulé)", "#fef9c3", "rgba(66,32,6,.85)", 1.3);
  W.gwOk.position.copy(tips[tips.length - 1]).add(new THREE.Vector3(0, 4.6, 0)); W.gwOk.visible = false; scene.add(W.gwOk);
  W.meshTips = tips;
}

function setChain(ch) {
  // real values from the server chain (names, RSSI, SF) replace the illustrative labels
  if (!W.hops || !ch || !ch.hops || !ch.hops.length) return;
  W.hops.forEach((hp, i) => {
    const h = ch.hops[Math.min(i, ch.hops.length - 1)];
    const txt = i < ch.hops.length ? `Saut ${i + 1} · RSSI ${h.rssi_dbm} dBm · SF${h.sf} · ACK ✓` : `Saut ${i + 1} · ACK ✓ (illustratif)`;
    const v = hp.lab.visible;
    S.scene.remove(hp.lab);
    hp.lab = textSprite(txt, "#bbf7d0", "rgba(5,46,22,.8)", 1.0);
    hp.lab.position.copy(hp.mid).add(new THREE.Vector3(0, 1.4, 0)); hp.lab.visible = v; S.scene.add(hp.lab);
  });
}

function updateMesh(st, time) {
  if (!W.hops) return;
  W.hops.forEach((hp, i) => {
    const t0 = LORA_T0 + i * HOP_GAP;
    const inFlight = st >= t0 && st < t0 + HOP_S;
    const acking = st >= t0 + HOP_S && st < t0 + HOP_S + ACK_S;
    const done = st >= t0 + HOP_S + ACK_S && st < 26;
    hp.beam.material.opacity = inFlight ? 0.55 + 0.25 * Math.sin(time * 20) : acking ? 0.35 : done ? 0.18 : 0;
    hp.base.material.opacity = st >= 0 && st < 26 ? 0.55 : 0.3;
    hp.pk.visible = inFlight;
    if (inFlight) hp.pk.position.copy(hp.curve.getPoint((st - t0) / HOP_S));
    hp.ack.visible = acking;
    if (acking) hp.ack.position.copy(hp.curve.getPoint(1 - (st - t0 - HOP_S) / ACK_S));
    hp.lab.visible = done;
    const tip = W.relayTips[i];
    if (tip) tip.material.color.set(inFlight || acking ? (Math.sin(time * 12) > 0 ? 0xffffff : 0x4cc9f0) : done ? 0x4ade80 : 0x4cc9f0);
  });
  const end = LORA_T0 + W.hops.length * HOP_GAP;
  W.gwOk.visible = st >= end && st < 26;
  if (st < 0) W.relayTips.forEach((t, k) => t.material.color.set(Math.sin(time * 3 + k) > 0.6 ? 0x9bf6ff : 0x4cc9f0));   // idle heartbeat
}

// ---------- état du scénario ----------
const ST = {};
function resetState() {
  Object.assign(ST, { fire: 0, spray: 0, lidOpen: 0, capsulesDropped: 0, burnt: 0 });
  W.drone.position.set(BOX_POS.x, 0.9, BOX_POS.z);
  W.lidL.rotation.z = 0; W.lidR.rotation.z = 0;
  W.capsules.forEach((c) => S.scene.remove(c.m)); W.capsules = [];
  W.bearing.visible = W.bearingLabel.visible = W.fireLabel.visible = false;
  if (W.hops) { W.hops.forEach((hp) => { hp.pk.visible = hp.ack.visible = hp.lab.visible = false; hp.beam.material.opacity = 0; }); W.gwOk.visible = false; }
  W.led.material.color.set(0x2a9d8f);
  W.trees.forEach((t) => t.cr.material !== W.burntMat || (t.cr.material = t.orig));
  [W.fire, W.smoke, W.spray].forEach((p) => p.userData.life.fill(0));
  S.t0 = -1; S.stepIdx = -1;
  if (W.trail) { W.trailN = 0; W.trail.geometry.setDrawRange(0, 0); }
}

const STEPS = [
  [0, "1/8 Veille : radar HB100 + capteurs actifs, réseau LoRa 433 MHz entre tours"],
  [2, "2/8 Départ de feu de test au Nord-Est de la tour"],
  [4.5, "3/8 Détection 3/3 : chaleur MLX90614 + CO₂ MH-Z19B + turbulence radar → azimut mesuré"],
  [5, "4/8 Relais LoRa multi-sauts : Tour 1 → Tour 2 → Tour 3 → Centre PC, ACK à chaque saut"],
  [6.5, "5/8 Extinction automatique < 1 s : buses de brumisation (portée ≈ 300 m)"],
  [9, "6/8 Drone-in-a-Box : ouverture et décollage automatique (70 km/h)"],
  [15, "7/8 Largage des capsules extinctrices au-dessus du foyer"],
  [22, "8/8 Feu maîtrisé, retour du drone à sa base — rapport post-incendie"],
];

function emit(p, i, x, y, z, vx, vy, vz, life) {
  const a = p.geometry.attributes.position.array;
  a[i * 3] = x; a[i * 3 + 1] = y; a[i * 3 + 2] = z;
  p.userData.vel[i * 3] = vx; p.userData.vel[i * 3 + 1] = vy; p.userData.vel[i * 3 + 2] = vz;
  p.userData.life[i] = life;
}

function stepParticles(p, dt, gravity, spawnFn, rate) {
  const a = p.geometry.attributes.position.array, v = p.userData.vel, L = p.userData.life;
  let spawn = rate * dt;
  for (let i = 0; i < L.length; i++) {
    if (L[i] > 0) {
      L[i] -= dt;
      v[i * 3 + 1] -= gravity * dt;
      a[i * 3] += v[i * 3] * dt; a[i * 3 + 1] += v[i * 3 + 1] * dt; a[i * 3 + 2] += v[i * 3 + 2] * dt;
      if (L[i] <= 0) a[i * 3 + 1] = -100;
    } else if (spawn >= 1 || (spawn > 0 && Math.random() < spawn)) {
      spawn -= 1; spawnFn(i);
    } else a[i * 3 + 1] = -100;
  }
  p.geometry.attributes.position.needsUpdate = true;
}

function lerp(a, b, t) { return a + (b - a) * Math.max(0, Math.min(1, t)); }

function update(dt, time) {
  const H = 12;
  const st = S.t0 < 0 ? -1 : time - S.t0;

  // pas du scénario
  if (st >= 0) {
    let idx = -1;
    STEPS.forEach(([t], i) => { if (st >= t) idx = i; });
    if (idx !== S.stepIdx) {
      S.stepIdx = idx;
      if (S.onStep && idx >= 0) S.onStep(STEPS[idx][1]);
      if (idx >= 0) window.dispatchEvent(new CustomEvent("hu3d-step", { detail: { idx, total: STEPS.length, text: STEPS[idx][1] } }));
    }
    // feu : croît de 2 s à 6.5 s, réduit par la brumisation puis par les capsules
    if (st < 2) ST.fire = 0;
    else if (st < 6.5) ST.fire = lerp(0, 1, (st - 2) / 4.5);
    else if (st < 15) ST.fire = lerp(1, 0.7, (st - 6.5) / 8.5);
    else if (st < 22) ST.fire = lerp(0.7, 0, (st - 15) / 7);
    else ST.fire = 0;
    ST.spray = st >= 6.5 && st < 21 ? 1 : 0;
    W.bearing.visible = W.bearingLabel.visible = st >= 4.5 && st < 24;
    W.fireLabel.visible = st >= 2 && st < 22;
    W.led.material.color.set(st >= 4.5 && st < 22 ? 0xe63946 : 0x2a9d8f);

    // couvercle + drone
    ST.lidOpen = st >= 9 && st < 30 ? Math.min(1, (st - 9) / 1.2) : st >= 30 ? Math.max(0, 1 - (st - 30) / 1.2) : 0;
    const top = new THREE.Vector3(BOX_POS.x, 9, BOX_POS.z);
    const over = FIRE_POS.clone().setY(9);
    if (st < 10) W.drone.position.set(BOX_POS.x, 0.9, BOX_POS.z);
    else if (st < 11.5) W.drone.position.set(BOX_POS.x, lerp(0.9, 9, (st - 10) / 1.5), BOX_POS.z);
    else if (st < 15) W.drone.position.lerpVectors(top, over, (st - 11.5) / 3.5);
    else if (st < 22) W.drone.position.copy(over).add(new THREE.Vector3(Math.sin(time * 1.5) * 1.2, 0, Math.cos(time * 1.5) * 1.2));
    else if (st < 27) W.drone.position.lerpVectors(over, top, (st - 22) / 5);
    else if (st < 29.5) W.drone.position.set(BOX_POS.x, lerp(9, 0.9, (st - 27) / 2.5), BOX_POS.z);
    else W.drone.position.set(BOX_POS.x, 0.9, BOX_POS.z);

    // capsules : 6 largages entre 15 s et 21 s
    const want = st >= 15 ? Math.min(6, Math.floor((st - 15) / 1) + 1) : 0;
    while (ST.capsulesDropped < want) {
      const m = new THREE.Mesh(new THREE.SphereGeometry(0.28, 12, 12), new THREE.MeshStandardMaterial({ color: 0xffb703, emissive: 0x442200 }));
      m.position.copy(W.drone.position).add(new THREE.Vector3(0, -0.4, 0));
      S.scene.add(m); W.capsules.push({ m, vy: 0, burst: 0 });
      ST.capsulesDropped++;
    }
    if (st > 34) { resetState(); if (S.onStep) S.onStep("Scénario terminé — ▶ pour rejouer"); }
  } else {
    W.drone.position.set(BOX_POS.x, 0.9, BOX_POS.z);
  }

  updateMesh(st, time);
  W.lidL.rotation.z = ST.lidOpen * 1.9; W.lidR.rotation.z = -ST.lidOpen * 1.9;
  const flying = W.drone.position.y > 1;

  // v7: drone trail (last 90 positions, one light line, no allocation per frame)
  if (W.trail) {
    if (flying) {
      const a = W.trail.geometry.attributes.position.array, n = W.trailMax;
      if (W.trailN >= n) { a.copyWithin(0, 3); W.trailN = n - 1; }
      a[W.trailN * 3] = W.drone.position.x; a[W.trailN * 3 + 1] = W.drone.position.y - 0.2; a[W.trailN * 3 + 2] = W.drone.position.z;
      W.trailN++;
      W.trail.geometry.attributes.position.needsUpdate = true;
      W.trail.geometry.setDrawRange(0, W.trailN);
    } else if (W.trailN) { W.trailN = Math.max(0, W.trailN - 2); W.trail.geometry.setDrawRange(0, W.trailN); }
  }

  // v7: guided camera. It follows the action (tower → fire → drone) with smooth easing and a slow
  // orbit; as soon as the user touches the view, the camera is theirs again.
  if (S.autoCam && st >= 0 && S.controls) {
    const meshFocus = W.meshTips ? W.meshTips[1].clone().lerp(W.meshTips[2], 0.5).setY(6) : TOWER_POS.clone();
    const focus = st < 2 ? TOWER_POS.clone().setY(6) : st < 5 ? FIRE_POS.clone().lerp(TOWER_POS, 0.35).setY(3)
      : st < 9.7 ? meshFocus : st < 22 ? W.drone.position.clone().lerp(FIRE_POS, 0.4) : TOWER_POS.clone().setY(5);
    const k = 1 - Math.exp(-dt * 1.2);
    if (st >= 4.6 && st < 9.7 && W.meshTips) {
      // v8: frame the whole relay chain (Tour 1 → Tour 2 → Tour 3 → Centre PC) while the packets hop
      const c = W.meshTips.reduce((acc, v) => acc.add(v), new THREE.Vector3()).multiplyScalar(1 / W.meshTips.length);
      const kk = 1 - Math.exp(-dt * 2.2);
      S.controls.target.lerp(c, kk);
      S.camera.position.lerp(c.clone().add(new THREE.Vector3(-26, 25, 36)), kk);
    } else {
    S.controls.target.lerp(focus, k);
    const off = S.camera.position.clone().sub(S.controls.target);
    off.applyAxisAngle(new THREE.Vector3(0, 1, 0), dt * 0.06);
    const want = st >= 5 && st < 9.7 ? 52 : 30 + 6 * Math.sin(st * 0.2);
    off.setLength(off.length() + (want - off.length()) * k);
    S.camera.position.copy(S.controls.target).add(off);
    }
  }
  W.rotors.forEach((r) => { r.rotation.y += (flying ? 40 : 0) * dt; r.material.opacity = flying ? 0.25 : 0.6; });

  W.capsules.forEach((c) => {
    if (c.m.position.y > 0.3) { c.vy -= 9.8 * dt; c.m.position.y += c.vy * dt; }
    else if (!c.burst) {
      c.burst = 1;
      c.m.material = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.8 });
    } else { c.m.scale.multiplyScalar(1 + 3 * dt); c.m.material.opacity = Math.max(0, c.m.material.opacity - dt); }
  });

  // feu
  const f = ST.fire;
  stepParticles(W.fire, dt, -1.5, (i) => {
    const r = 3 * f;
    emit(W.fire, i, FIRE_POS.x + (Math.random() - 0.5) * r, 0.2, FIRE_POS.z + (Math.random() - 0.5) * r,
      (Math.random() - 0.5) * 0.6 + 0.4, 1.5 + Math.random() * 2, (Math.random() - 0.5) * 0.6 - 0.4, 0.6 + Math.random() * 0.8);
  }, 600 * f);
  W.fire.material.size = 0.6 + f * 0.8;
  W.fire.material.color.setHSL(0.06 + Math.random() * 0.03, 1, 0.55);
  W.fireLight.intensity = f * (30 + Math.random() * 15);
  stepParticles(W.smoke, dt, -0.4, (i) => {
    emit(W.smoke, i, FIRE_POS.x + (Math.random() - 0.5) * 2, 2.5, FIRE_POS.z + (Math.random() - 0.5) * 2,
      0.8 + Math.random() * 0.4, 1.2 + Math.random(), -0.8 - Math.random() * 0.4, 4 + Math.random() * 2);
  }, 60 * f);

  // arbres brûlés autour du foyer
  if (!W.burntMat) W.burntMat = new THREE.MeshLambertMaterial({ color: 0x2b2b2b });
  W.trees.forEach((t) => {
    if (!t.orig) t.orig = t.cr.material;
    if (f > 0.3 && t.d < 2 + f * 4) t.cr.material = W.burntMat;
  });

  // brumisation depuis les buses vers le feu
  const target = FIRE_POS.clone().setY(0.5);
  stepParticles(W.spray, dt, 9.8, (i) => {
    const n = W.nozzles[i % W.nozzles.length];
    const dir = target.clone().sub(new THREE.Vector3(n.x, H, n.z));
    const dist = dir.length(); dir.normalize();
    const sp = 11 + Math.random() * 2;
    const tFlight = dist / sp;
    emit(W.spray, i, n.x, H - 0.3, n.z,
      dir.x * sp + (Math.random() - 0.5) * 1.2, (9.8 * tFlight) / 2 + dir.y * sp * 0.2 + (Math.random() - 0.5),
      dir.z * sp + (Math.random() - 0.5) * 1.2, tFlight * 1.05);
  }, 700 * ST.spray);

  // ondes radar HB100 : anneaux qui partent du radar vers la zone surveillée (direction du foyer)
  const rdir = FIRE_POS.clone().setY(1).sub(W.radarOrigin).normalize();
  W.waves.forEach((w) => {
    const ph = (time * 0.5 + w.userData.phase) % 1;
    w.position.copy(W.radarOrigin).addScaledVector(rdir, ph * 16);
    w.scale.setScalar(0.4 + ph * 3.2);
    w.lookAt(FIRE_POS.x, 1, FIRE_POS.z);
    w.material.opacity = (1 - ph) * 0.7;
    w.material.color.set(f > 0.2 ? 0xffb703 : 0x4cc9f0);
  });
  W.lora.forEach((m) => {
    const ph = (time * 0.7 + m.userData.phase) % 1;
    m.scale.setScalar(0.3 + ph * 4); m.material.opacity = (1 - ph) * 0.5;
  });
  W.antTip.material.color.set(Math.sin(time * 6) > 0 ? 0x4cc9f0 : 0x1d3557);
}

function loop() {
  if (!S.running) return;
  S.raf = requestAnimationFrame(loop);
  const dt = Math.min(0.05, S.clock.getDelta());
  update(dt, S.clock.elapsedTime);
  S.controls.update();
  S.renderer.render(S.scene, S.camera);
}

function resize() {
  if (!S.container || !S.renderer) return;
  const w = S.container.clientWidth || 600, h = S.container.clientHeight || 400;
  S.renderer.setSize(w, h, false);
  S.camera.aspect = w / h; S.camera.updateProjectionMatrix();
}

function init(container) {
  S.container = container;
  S.renderer = new THREE.WebGLRenderer({ antialias: true });
  S.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  S.renderer.domElement.style.width = "100%"; S.renderer.domElement.style.height = "100%";
  S.renderer.domElement.style.display = "block";
  container.appendChild(S.renderer.domElement);
  S.scene = new THREE.Scene();
  S.camera = new THREE.PerspectiveCamera(50, 1.6, 0.1, 400);
  S.camera.position.set(-26, 20, 30);
  S.controls = new OrbitControls(S.camera, S.renderer.domElement);
  S.controls.target.set(4, 4, -3);
  S.controls.enableDamping = true;
  S.controls.maxPolarAngle = Math.PI / 2.05;
  S.controls.minDistance = 8; S.controls.maxDistance = 90;
  S.controls.addEventListener("start", () => { S.autoCam = false; });
  build();
  if (S.pendingChain) { setChain(S.pendingChain); S.pendingChain = null; }
  if (window.ResizeObserver) new ResizeObserver(resize).observe(container);
  window.addEventListener("resize", resize);
  S.inited = true;
}

window.HU3D = {
  start(container) {
    try {
      if (!S.inited) init(container);
      else if (S.container !== container) { container.appendChild(S.renderer.domElement); S.container = container; }
      resize();
      if (!S.running) { S.running = true; S.clock.getDelta(); loop(); }
    } catch (e) {
      console.warn("HU3D:", e);
      container.innerHTML = '<div style="padding:20px;color:#f1faee">WebGL indisponible sur ce navigateur : la simulation 3D ne peut pas s\'afficher.</div>';
    }
  },
  stop() { S.running = false; cancelAnimationFrame(S.raf); },
  play(onStep) {
    if (!S.inited) return;
    resetState();
    S.onStep = onStep || null;
    S.t0 = S.clock.elapsedTime;
    S.autoCam = true;
  },
  reset() { if (S.inited) { resetState(); if (S.onStep) S.onStep(""); } },
  setChain(ch) { try { if (S.inited) setChain(ch); else S.pendingChain = ch; } catch (e) { console.warn("HU3D chain:", e); } },
  get state() { return { ...ST, running: S.running, t: S.t0 < 0 ? null : S.clock.elapsedTime - S.t0, duration: DURATION, step: S.stepIdx, steps: STEPS.map((x) => x[1]) }; },
};
window.dispatchEvent(new Event("hu3d-ready"));
