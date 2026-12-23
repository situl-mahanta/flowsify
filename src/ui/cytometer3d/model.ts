// CytoFLEX-inspired 3D benchtop flow cytometer with recessed right-front 5 mL FACS tube bay,
// descending sample injection (conjection) probe tube, 96-well plate loader, and upper laser optics band.
import * as THREE from 'three';
import {
  createChassisGrainTexture,
  createContactShadowTexture,
  createFrontDoorTexture,
  createParticleSpriteTexture,
  createPlateTopTexture,
  createRearPanelTexture,
  createSideVentTexture,
} from './materials';
import type { ThemeMeta } from '../theme';

export type CytometerModuleId = 'tube' | 'optics' | 'screen';

export interface CytometerModuleMeta {
  id: CytometerModuleId;
  label: string;
  hint: string;
}

export const CYTOMETER_MODULES: readonly CytometerModuleMeta[] = [
  { id: 'tube', label: 'New analysis', hint: 'Upload FCS files to run' },
  { id: 'optics', label: 'How it works', hint: 'Upload, laser run & gating' },
  { id: 'screen', label: 'Earlier analyses', hint: 'Reopen or delete saved runs' },
] as const;

export interface CytometerRig {
  root: THREE.Group;
  hitTargets: THREE.Mesh[];
  anchors: Record<CytometerModuleId, THREE.Object3D>;
  setHovered: (id: CytometerModuleId | null) => void;
  applyTheme: (meta: ThemeMeta) => void;
  update: (dt: number, elapsed: number) => void;
  setRunState: (state: { active: boolean; progress: number; tubeLoad: number }) => void;
  dispose: () => void;
}

function roundedRectShape(w: number, h: number, r: number): THREE.Shape {
  const s = new THREE.Shape();
  const hw = w / 2;
  const hh = h / 2;
  const rad = Math.min(r, hw, hh);
  s.moveTo(-hw + rad, -hh);
  s.lineTo(hw - rad, -hh);
  s.quadraticCurveTo(hw, -hh, hw, -hh + rad);
  s.lineTo(hw, hh - rad);
  s.quadraticCurveTo(hw, hh, hw - rad, hh);
  s.lineTo(-hw + rad, hh);
  s.quadraticCurveTo(-hw, hh, -hw, hh - rad);
  s.lineTo(-hw, -hh + rad);
  s.quadraticCurveTo(-hw, -hh, -hw + rad, -hh);
  return s;
}

/** Authentic 5 mL FACS tube profile (tall slender polystyrene round-bottom tube, y=0 tip, y=height open rim). */
function facsTubeProfile(radius: number, height: number, offset = 0): THREE.Vector2[] {
  const r = Math.max(0.015, radius - offset);
  const pts: THREE.Vector2[] = [];
  const capSteps = 14;
  for (let i = 0; i <= capSteps; i++) {
    const a = (i / capSteps) * (Math.PI / 2);
    const x = Math.sin(a) * r;
    const y = offset + r - Math.cos(a) * r;
    pts.push(new THREE.Vector2(Math.max(0.002, x), y));
  }
  pts.push(new THREE.Vector2(r, height));
  if (offset === 0) {
    // Classic snap-cap flange lip of a 12×75 mm FACS tube
    pts.push(new THREE.Vector2(r + 0.022, height + 0.006));
    pts.push(new THREE.Vector2(r + 0.024, height + 0.026));
    pts.push(new THREE.Vector2(r - 0.008, height + 0.028));
  }
  return pts;
}

export function buildCytometerRig(options: {
  isSoftwareGl: boolean;
  maxAnisotropy: number;
  initialTheme: ThemeMeta;
}): CytometerRig {
  const { isSoftwareGl, maxAnisotropy, initialTheme } = options;
  const root = new THREE.Group();
  root.name = 'flowsify_cytoflex';

  const disposables: { dispose: () => void }[] = [];
  const track = <T extends { dispose: () => void }>(obj: T): T => {
    disposables.push(obj);
    return obj;
  };

  const getBaseHex = (meta: ThemeMeta) =>
    meta.scheme === 'dark'
      ? '#344154'
      : meta.id === 'ivory'
        ? '#FFFFFF'
        : meta.id === 'sage'
          ? '#FBFDFB'
          : meta.id === 'lavender'
            ? '#FDFCFF'
            : '#FAFDFE';

  // --- Shared Procedural Textures ---
  const grainTex = track(createChassisGrainTexture(maxAnisotropy));
  const shadowTex = track(createContactShadowTexture());
  const particleTex = track(createParticleSpriteTexture());
  let frontTex = createFrontDoorTexture(getBaseHex(initialTheme), initialTheme.accent, initialTheme.scheme === 'dark', maxAnisotropy);
  let ventTex = createSideVentTexture(getBaseHex(initialTheme), initialTheme.scheme === 'dark', maxAnisotropy);
  let rearTex = createRearPanelTexture(initialTheme.scheme === 'dark', maxAnisotropy);
  let plateTex = createPlateTopTexture(initialTheme.accent);

  // --- Double-Layer Grounded Contact Shadow (wide soft AO + tight dark core under feet) ---
  const shadowMat = track(
    new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: initialTheme.scheme === 'dark' ? 0.98 : 0.90,
    })
  );
  const shadowPlane = new THREE.Mesh(track(new THREE.PlaneGeometry(6.8, 5.2)), shadowMat);
  shadowPlane.rotation.x = -Math.PI / 2;
  shadowPlane.position.set(0, 0.004, 0.30);
  root.add(shadowPlane);

  const shadowCoreMat = track(
    new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      opacity: initialTheme.scheme === 'dark' ? 0.95 : 0.78,
    })
  );
  const shadowCore = new THREE.Mesh(track(new THREE.PlaneGeometry(4.2, 3.0)), shadowCoreMat);
  shadowCore.rotation.x = -Math.PI / 2;
  shadowCore.position.set(0.05, 0.006, 0.14);
  root.add(shadowCore);

  // --- Core Materials ---
  const chassisMat = track(
    new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(getBaseHex(initialTheme)),
      map: grainTex,
      roughness: 0.32,
      metalness: 0.06,
      clearcoat: 0.28,
      clearcoatRoughness: 0.26,
    })
  );
  const darkRecessMat = track(
    new THREE.MeshStandardMaterial({
      color: new THREE.Color('#131922'),
      roughness: 0.62,
      metalness: 0.35,
    })
  );
  const metalMat = track(
    new THREE.MeshStandardMaterial({
      color: new THREE.Color('#CED4DC'),
      roughness: 0.22,
      metalness: 0.88,
    })
  );
  const rubberMat = track(
    new THREE.MeshStandardMaterial({
      color: new THREE.Color('#23262B'),
      roughness: 0.88,
      metalness: 0.05,
    })
  );
  const accentBandMat = track(
    new THREE.MeshStandardMaterial({
      color: new THREE.Color(initialTheme.accent),
      emissive: new THREE.Color(initialTheme.accent),
      emissiveIntensity: 0.08,
      roughness: 0.26,
      metalness: 0.18,
    })
  );
  const frontDoorMat = track(
    new THREE.MeshStandardMaterial({
      map: frontTex,
      roughness: 0.38,
      metalness: 0.04,
    })
  );
  const sideVentMat = track(
    new THREE.MeshStandardMaterial({
      map: ventTex,
      roughness: 0.4,
      metalness: 0.06,
    })
  );
  const rearPlateMat = track(
    new THREE.MeshStandardMaterial({
      map: rearTex,
      roughness: 0.62,
      metalness: 0.15,
    })
  );

  // --- Four Low-Profile Instrument Feet (grounded at y = 0) ---
  const footGeo = track(new THREE.CylinderGeometry(0.18, 0.20, 0.14, 24));
  const footCoords: [number, number][] = [
    [-1.42, 0.96],
    [1.42, 0.96],
    [-1.42, -0.96],
    [1.42, -0.96],
  ];
  for (const [fx, fz] of footCoords) {
    const foot = new THREE.Mesh(footGeo, rubberMat);
    foot.position.set(fx, 0.07, fz);
    foot.castShadow = !isSoftwareGl;
    root.add(foot);
  }

  // --- CytoFLEX Architectural Chassis Silhouette ---
  const bodyBottom = 0.14;
  // Slightly recessed left flank shoulder (mirrors the photo silhouette!)
  const leftShoulderShape = roundedRectShape(0.42, 2.48, 0.08);
  const leftShoulderGeo = track(
    new THREE.ExtrudeGeometry(leftShoulderShape, { depth: 2.38, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.035, bevelSegments: 3 })
  );
  leftShoulderGeo.center();
  const leftShoulder = new THREE.Mesh(leftShoulderGeo, chassisMat);
  leftShoulder.position.set(-1.66, bodyBottom + 1.24, -0.04);
  leftShoulder.castShadow = !isSoftwareGl;
  leftShoulder.receiveShadow = true;
  root.add(leftShoulder);

  // Rear main block behind the front doors and tube bay
  const coreShape = roundedRectShape(2.96, 2.58, 0.12);
  const coreGeo = track(
    new THREE.ExtrudeGeometry(coreShape, { depth: 1.94, bevelEnabled: true, bevelThickness: 0.05, bevelSize: 0.04, bevelSegments: 3 })
  );
  coreGeo.center();
  const coreBlock = new THREE.Mesh(coreGeo, chassisMat);
  coreBlock.position.set(0.02, bodyBottom + 1.29, -0.24);
  coreBlock.castShadow = !isSoftwareGl;
  coreBlock.receiveShadow = true;
  root.add(coreBlock);

  // Sleek overhanging right side enclosure wall (with louvered vent strip!)
  const rightWallShape = roundedRectShape(0.84, 2.52, 0.09);
  const rightWallGeo = track(
    new THREE.ExtrudeGeometry(rightWallShape, { depth: 2.48, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.035, bevelSegments: 3 })
  );
  rightWallGeo.center();
  const rightWall = new THREE.Mesh(rightWallGeo, chassisMat);
  rightWall.position.set(1.48, bodyBottom + 1.26, 0.02);
  // Cut out lower-front corner visually by placing the side vent wall higher + recessed dark tube alcove below
  root.remove(rightWall);

  // Build right side enclosure cleanly around the open front-right FACS tube bay:
  // Upper hood above the FACS tube bay (y: bodyBottom+1.34 to bodyBottom+2.52)
  const rHoodGeo = track(new THREE.BoxGeometry(0.86, 1.18, 2.48));
  const rHood = new THREE.Mesh(rHoodGeo, chassisMat);
  rHood.position.set(1.48, bodyBottom + 1.93, 0.03);
  rHood.castShadow = !isSoftwareGl;
  rHood.receiveShadow = true;
  root.add(rHood);

  // Side louver vent decal panel on outer right wall
  const ventPanel = new THREE.Mesh(track(new THREE.PlaneGeometry(2.26, 1.06)), sideVentMat);
  ventPanel.rotation.y = Math.PI / 2;
  ventPanel.position.set(1.915, bodyBottom + 1.93, 0.02);
  root.add(ventPanel);

  // Rear lower right pillar behind the open FACS tube bay (so tube bay is wide open on front + right!)
  const rRearGeo = track(new THREE.BoxGeometry(0.86, 1.34, 1.56));
  const rRear = new THREE.Mesh(rRearGeo, chassisMat);
  rRear.position.set(1.48, bodyBottom + 0.67, -0.43);
  rRear.castShadow = !isSoftwareGl;
  rRear.receiveShadow = true;
  root.add(rRear);

  // Base floor shelf of the recessed FACS tube alcove
  const rShelfGeo = track(new THREE.BoxGeometry(0.86, 0.06, 0.96));
  const rShelf = new THREE.Mesh(rShelfGeo, metalMat);
  rShelf.position.set(1.48, bodyBottom + 0.03, 0.79);
  rShelf.receiveShadow = true;
  root.add(rShelf);

  // Dark interior wall lining the FACS tube alcove
  const alcoveBack = new THREE.Mesh(track(new THREE.BoxGeometry(0.76, 1.28, 0.06)), darkRecessMat);
  alcoveBack.position.set(1.48, bodyBottom + 0.70, 0.36);
  root.add(alcoveBack);
  const alcoveSide = new THREE.Mesh(track(new THREE.BoxGeometry(0.06, 1.28, 0.90)), darkRecessMat);
  alcoveSide.position.set(1.10, bodyBottom + 0.70, 0.80);
  root.add(alcoveSide);

  // Upper front lid / hood above the blue accent band
  const upperHoodGeo = track(new THREE.BoxGeometry(2.58, 0.62, 0.56));
  const upperHood = new THREE.Mesh(upperHoodGeo, chassisMat);
  upperHood.position.set(-0.21, bodyBottom + 2.27, 0.94);
  upperHood.castShadow = !isSoftwareGl;
  root.add(upperHood);

  // Crisp recessed vertical shadow gaps flanking the front module (adds instant CytoFLEX depth!)
  const seamLeft = new THREE.Mesh(track(new THREE.BoxGeometry(0.032, 2.50, 0.44)), darkRecessMat);
  seamLeft.position.set(-1.49, bodyBottom + 1.25, 0.98);
  root.add(seamLeft);
  const seamRight = new THREE.Mesh(track(new THREE.BoxGeometry(0.032, 2.50, 0.44)), darkRecessMat);
  seamRight.position.set(1.07, bodyBottom + 1.25, 0.98);
  root.add(seamRight);
  const seamHood = new THREE.Mesh(track(new THREE.BoxGeometry(2.60, 0.04, 0.14)), darkRecessMat);
  seamHood.position.set(-0.21, bodyBottom + 1.95, 1.18);
  root.add(seamHood);

  // Subtle horizontal accent seam line continuing across the right shoulder hood
  const rightStripe = new THREE.Mesh(track(new THREE.BoxGeometry(0.865, 0.025, 0.03)), accentBandMat);
  rightStripe.position.set(1.48, bodyBottom + 1.35, 1.265);
  root.add(rightStripe);

  // Rear detailed panel
  const rearPlate = new THREE.Mesh(track(new THREE.PlaneGeometry(2.6, 1.86)), rearPlateMat);
  rearPlate.rotation.y = Math.PI;
  rearPlate.position.set(0.02, bodyBottom + 1.30, -1.27);
  root.add(rearPlate);

  // =========================================================================
  // MODULE 2: UPPER LASER / OPTICS BAND + POWER RING -> "How it works"
  // =========================================================================
  const bandY = bodyBottom + 1.80;
  const bandZ = 1.20;

  const opticsBand = new THREE.Mesh(track(new THREE.BoxGeometry(2.58, 0.27, 0.14)), accentBandMat);
  opticsBand.position.set(-0.21, bandY, bandZ);
  root.add(opticsBand);

  // Machined circular power button recessed right side of the accent band
  const powerRingMat = track(
    new THREE.MeshStandardMaterial({
      color: new THREE.Color('#DCE3EC'),
      emissive: new THREE.Color(initialTheme.accent),
      emissiveIntensity: 0.45,
      roughness: 0.18,
      metalness: 0.85,
    })
  );
  const powerOuter = new THREE.Mesh(track(new THREE.CylinderGeometry(0.11, 0.115, 0.05, 28)), metalMat);
  powerOuter.rotation.x = Math.PI / 2;
  powerOuter.position.set(0.76, bandY, bandZ + 0.068);
  root.add(powerOuter);

  const powerInner = new THREE.Mesh(track(new THREE.TorusGeometry(0.058, 0.013, 12, 24)), powerRingMat);
  powerInner.position.set(0.76, bandY, bandZ + 0.095);
  root.add(powerInner);

  // Clean recessed dark side optics slot visible when rotated slightly or running
  const opticsSlotMat = track(
    new THREE.MeshBasicMaterial({
      color: new THREE.Color(initialTheme.accent),
      transparent: true,
      opacity: 0.72,
    })
  );
  const laserGlowBar = new THREE.Mesh(track(new THREE.BoxGeometry(0.025, 0.12, 0.88)), opticsSlotMat);
  laserGlowBar.position.set(1.075, bodyBottom + 1.05, 0.82);
  root.add(laserGlowBar);

  // Clean lower front door with curved dotted motif & etched "Flowsify" wordmark
  const frontDoor = new THREE.Mesh(track(new THREE.PlaneGeometry(2.58, 1.66)), frontDoorMat);
  frontDoor.position.set(-0.21, bodyBottom + 0.83, 1.245);
  root.add(frontDoor);
  // Thickness box backing the front door
  const frontDoorBack = new THREE.Mesh(track(new THREE.BoxGeometry(2.58, 1.66, 0.48)), chassisMat);
  frontDoorBack.position.set(-0.21, bodyBottom + 0.83, 1.00);
  frontDoorBack.castShadow = !isSoftwareGl;
  frontDoorBack.receiveShadow = true;
  root.add(frontDoorBack);

  // =========================================================================
  // MODULE 3: FRONT 96-WELL PLATE LOADER TRAY -> "Earlier analyses"
  // =========================================================================
  const loaderX = -0.26;
  const loaderY = bodyBottom + 0.30;
  const loaderZ = 1.48;

  const loaderGroup = new THREE.Group();
  loaderGroup.position.set(loaderX, loaderY, loaderZ);

  // Recessed bay frame on the front door
  const bayHole = new THREE.Mesh(track(new THREE.BoxGeometry(1.52, 0.50, 0.08)), darkRecessMat);
  bayHole.position.set(0, 0.12, -0.21);
  loaderGroup.add(bayHole);

  // Hinged fold-down door lying flat below the tray
  const trayDoor = new THREE.Mesh(track(new THREE.BoxGeometry(1.48, 0.04, 0.62)), chassisMat);
  trayDoor.position.set(0, -0.13, 0.06);
  trayDoor.rotation.x = 0.04;
  trayDoor.receiveShadow = true;
  loaderGroup.add(trayDoor);

  // Pale anodized carrier tray platform
  const carrierGlowMat = track(
    new THREE.MeshStandardMaterial({
      color: new THREE.Color('#D5E0D8'),
      emissive: new THREE.Color(initialTheme.accent),
      emissiveIntensity: 0.0,
      roughness: 0.45,
      metalness: 0.25,
    })
  );
  const carrier = new THREE.Mesh(track(new THREE.BoxGeometry(1.42, 0.065, 0.92)), carrierGlowMat);
  carrier.position.set(0, -0.02, 0.16);
  carrier.castShadow = !isSoftwareGl;
  loaderGroup.add(carrier);

  // Translucent frosted white 96-well microplate resting flush on carrier
  const plateBody = new THREE.Mesh(
    track(new THREE.BoxGeometry(1.24, 0.24, 0.80)),
    track(
      new THREE.MeshPhysicalMaterial({
        color: new THREE.Color('#F7F9FC'),
        roughness: 0.24,
        metalness: 0.02,
        clearcoat: 0.45,
      })
    )
  );
  plateBody.position.set(0, 0.13, 0.16);
  plateBody.castShadow = !isSoftwareGl;
  loaderGroup.add(plateBody);

  const plateTopMat = track(new THREE.MeshStandardMaterial({ map: plateTex, roughness: 0.25, metalness: 0.05 }));
  const plateTop = new THREE.Mesh(track(new THREE.PlaneGeometry(1.20, 0.76)), plateTopMat);
  plateTop.rotation.x = -Math.PI / 2;
  plateTop.position.set(0, 0.252, 0.16);
  loaderGroup.add(plateTop);

  // Metallic retention clips on front of microplate
  const clipGeo = track(new THREE.BoxGeometry(0.08, 0.14, 0.04));
  for (const cx of [-0.34, 0.34]) {
    const clip = new THREE.Mesh(clipGeo, metalMat);
    clip.position.set(cx, 0.12, 0.57);
    loaderGroup.add(clip);
  }
  root.add(loaderGroup);

  // =========================================================================
  // MODULE 1: RECESSED 5 mL FACS TUBE + INJECTION (CONJECTION) PROBE -> "New analysis"
  // =========================================================================
  const bayX = 1.48;
  const bayBaseY = bodyBottom + 0.06;
  const bayZ = 0.92;

  const tubeBayGroup = new THREE.Group();
  tubeBayGroup.position.set(bayX, bayBaseY, bayZ);

  // Motorized circular stainless steel tube holder collar & side guide arm
  const holderGlowMat = track(
    new THREE.MeshStandardMaterial({
      color: new THREE.Color('#C8CFD8'),
      emissive: new THREE.Color(initialTheme.accent),
      emissiveIntensity: 0.0,
      roughness: 0.24,
      metalness: 0.85,
    })
  );
  const holderBase = new THREE.Mesh(track(new THREE.CylinderGeometry(0.18, 0.19, 0.03, 28)), holderGlowMat);
  holderBase.position.y = 0.015;
  tubeBayGroup.add(holderBase);

  const holderRing = new THREE.Mesh(track(new THREE.TorusGeometry(0.135, 0.016, 12, 32)), holderGlowMat);
  holderRing.rotation.x = Math.PI / 2;
  holderRing.position.y = 0.32;
  tubeBayGroup.add(holderRing);

  // Upper injection manifold block inside the top of the recessed bay
  const manifold = new THREE.Mesh(track(new THREE.BoxGeometry(0.32, 0.16, 0.28)), metalMat);
  manifold.position.set(0, 1.14, -0.06);
  tubeBayGroup.add(manifold);

  // Fine stainless steel **CONJECTION / INJECTION SAMPLE PROBE** descending right into the FACS tube liquid!
  const probeOuter = new THREE.Mesh(track(new THREE.CylinderGeometry(0.015, 0.012, 0.98, 14)), metalMat);
  probeOuter.position.set(0, 0.62, 0);
  probeOuter.renderOrder = 3;
  tubeBayGroup.add(probeOuter);

  // Tiny aspirating glowing sample tip stream moving UP inside the probe tube when running
  const aspirateCount = 10;
  const aspGeo = track(new THREE.SphereGeometry(0.010, 8, 8));
  const aspMat = track(new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9 }));
  const aspirateDots = new THREE.InstancedMesh(aspGeo, aspMat, aspirateCount);
  aspirateDots.frustumCulled = false;
  tubeBayGroup.add(aspirateDots);

  // --- Authentic 12×75 mm 5 mL FACS Tube Assembly ---
  const tubeGroup = new THREE.Group();
  tubeGroup.position.set(0, 0.04, 0);
  const facsR = 0.118;
  const facsH = 0.92;

  // Clear polystyrene round-bottom FACS tube wall
  const glassGeo = track(new THREE.LatheGeometry(facsTubeProfile(facsR, facsH, 0), 36));
  const glassMat = track(
    new THREE.MeshPhysicalMaterial({
      color: new THREE.Color('#FFFFFF'),
      roughness: 0.04,
      metalness: 0.0,
      clearcoat: 1.0,
      clearcoatRoughness: 0.03,
      ior: 1.56,
      reflectivity: 0.92,
      transmission: isSoftwareGl ? 0 : 0.90,
      thickness: isSoftwareGl ? 0 : 0.14,
      transparent: true,
      opacity: isSoftwareGl ? 0.34 : 0.96,
      depthWrite: false,
      side: THREE.FrontSide,
    })
  );
  const tubeGlass = new THREE.Mesh(glassGeo, glassMat);
  tubeGlass.renderOrder = 6;
  tubeGroup.add(tubeGlass);

  // Crisp glossy specular streak along the slender FACS tube
  const streak = new THREE.Mesh(
    track(new THREE.CylinderGeometry(facsR + 0.003, facsR + 0.003, 0.72, 20, 1, true, -0.35, 0.28)),
    track(new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.48, depthWrite: false, side: THREE.DoubleSide }))
  );
  streak.position.y = 0.50;
  streak.renderOrder = 7;
  tubeGroup.add(streak);

  // Tinted liquid fill inside the FACS tube (drains visibly during sample acquisition!)
  const liquidGroup = new THREE.Group();
  const baseLiquidH = 0.62;
  const liqGeo = track(new THREE.LatheGeometry(facsTubeProfile(facsR - 0.012, baseLiquidH, 0.012), 30));
  const liquidMat = track(
    new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(initialTheme.accent),
      roughness: 0.12,
      metalness: 0.0,
      clearcoat: 0.55,
      transparent: true,
      opacity: 0.56,
      depthWrite: false,
    })
  );
  const liquidMesh = new THREE.Mesh(liqGeo, liquidMat);
  liquidMesh.renderOrder = 4;
  liquidGroup.add(liquidMesh);

  // Curved glowing meniscus disc
  const meniscusMat = track(
    new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.70,
      depthWrite: false,
      side: THREE.DoubleSide,
    })
  );
  const meniscus = new THREE.Mesh(track(new THREE.CircleGeometry(facsR - 0.013, 24)), meniscusMat);
  meniscus.rotation.x = -Math.PI / 2;
  meniscus.position.y = baseLiquidH + 0.003;
  meniscus.renderOrder = 5;
  liquidGroup.add(meniscus);
  tubeGroup.add(liquidGroup);

  // Fine suspended particles drifting inside the FACS tube liquid
  const particleCount = 96;
  const pPos = new Float32Array(particleCount * 3);
  const pVel = new Float32Array(particleCount);
  const pSeed = new Float32Array(particleCount);
  for (let i = 0; i < particleCount; i++) {
    const r = 0.02 + Math.sqrt(Math.random()) * (facsR - 0.036);
    const a = Math.random() * Math.PI * 2;
    pPos[i * 3] = Math.cos(a) * r;
    pPos[i * 3 + 1] = 0.08 + Math.random() * (baseLiquidH - 0.12);
    pPos[i * 3 + 2] = Math.sin(a) * r;
    pVel[i] = 0.04 + Math.random() * 0.08;
    pSeed[i] = Math.random() * Math.PI * 2;
  }
  const particleGeo = track(new THREE.BufferGeometry());
  particleGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
  const particleMat = track(
    new THREE.PointsMaterial({
      size: 0.022,
      map: particleTex,
      color: new THREE.Color('#FFFFFF'),
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    })
  );
  const particles = new THREE.Points(particleGeo, particleMat);
  particles.renderOrder = 5;
  particles.frustumCulled = false;
  tubeGroup.add(particles);

  // Rising micro-bubbles inside the FACS tube
  const bubbleCount = 16;
  const bubbleGeo = track(new THREE.SphereGeometry(0.011, 8, 8));
  const bubbleMat = track(
    new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      roughness: 0.03,
      metalness: 0.1,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
    })
  );
  const bubbles = new THREE.InstancedMesh(bubbleGeo, bubbleMat, bubbleCount);
  bubbles.renderOrder = 5;
  bubbles.frustumCulled = false;
  const bubbleData = Array.from({ length: bubbleCount }, (_, i) => ({
    angle: (i / bubbleCount) * Math.PI * 2 + Math.random() * 0.8,
    radius: 0.03 + Math.random() * (facsR - 0.05),
    y: 0.07 + Math.random() * (baseLiquidH - 0.10),
    speed: 0.045 + Math.random() * 0.06,
    scale: 0.55 + Math.random() * 0.9,
    phase: Math.random() * Math.PI * 2,
  }));
  tubeGroup.add(bubbles);

  tubeBayGroup.add(tubeGroup);
  root.add(tubeBayGroup);

  // =========================================================================
  // RAYCAST HIT PROXIES (Layer 1 — effortless picking at any rotation)
  // =========================================================================
  const proxyMat = track(new THREE.MeshBasicMaterial({ visible: false }));
  const makeProxy = (id: CytometerModuleId, w: number, h: number, d: number, x: number, y: number, z: number) => {
    const m = new THREE.Mesh(track(new THREE.BoxGeometry(w, h, d)), proxyMat);
    m.position.set(x, y, z);
    m.layers.set(1);
    m.userData.moduleId = id;
    root.add(m);
    return m;
  };
  const hitTargets = [
    makeProxy('tube', 0.92, 1.38, 0.98, bayX, bodyBottom + 0.68, bayZ),
    makeProxy('optics', 2.66, 0.52, 0.55, -0.21, bandY, bandZ + 0.05),
    makeProxy('screen', 1.62, 0.64, 1.15, loaderX, loaderY + 0.16, loaderZ + 0.12),
  ];

  const makeAnchor = (x: number, y: number, z: number) => {
    const o = new THREE.Object3D();
    o.position.set(x, y, z);
    root.add(o);
    return o;
  };
  const anchors: Record<CytometerModuleId, THREE.Object3D> = {
    tube: makeAnchor(bayX + 0.25, bodyBottom + 0.72, bayZ + 0.24),
    optics: makeAnchor(-0.21, bandY + 0.22, bandZ + 0.24),
    screen: makeAnchor(loaderX, loaderY + 0.28, loaderZ + 0.55),
  };

  let hovered: CytometerModuleId | null = null;
  let runActive = false;
  let runProgress = 0;
  let tubeLoad = 0;
  const dummy = new THREE.Object3D();

  const applyTheme = (meta: ThemeMeta) => {
    const isDark = meta.scheme === 'dark';
    const baseHex = getBaseHex(meta);
    chassisMat.color.set(baseHex);
    accentBandMat.color.set(meta.accent);
    accentBandMat.emissive.set(meta.accent);
    powerRingMat.emissive.set(meta.accent);
    opticsSlotMat.color.set(meta.accent);
    holderGlowMat.emissive.set(meta.accent);
    carrierGlowMat.emissive.set(meta.accent);
    liquidMat.color.set(meta.accent);
    shadowMat.opacity = isDark ? 0.98 : 0.90;
    shadowCoreMat.opacity = isDark ? 0.95 : 0.78;

    const prevFront = frontTex;
    frontTex = createFrontDoorTexture(baseHex, meta.accent, isDark, maxAnisotropy);
    frontDoorMat.map = frontTex;
    frontDoorMat.needsUpdate = true;
    prevFront.dispose();

    const prevVent = ventTex;
    ventTex = createSideVentTexture(baseHex, isDark, maxAnisotropy);
    sideVentMat.map = ventTex;
    sideVentMat.needsUpdate = true;
    prevVent.dispose();

    const prevRear = rearTex;
    rearTex = createRearPanelTexture(isDark, maxAnisotropy);
    rearPlateMat.map = rearTex;
    rearPlateMat.needsUpdate = true;
    prevRear.dispose();

    const prevPlate = plateTex;
    plateTex = createPlateTopTexture(meta.accent);
    plateTopMat.map = plateTex;
    plateTopMat.needsUpdate = true;
    prevPlate.dispose();
  };

  const setHovered = (id: CytometerModuleId | null) => {
    hovered = id;
  };

  const setRunState = (state: { active: boolean; progress: number; tubeLoad: number }) => {
    runActive = state.active;
    runProgress = THREE.MathUtils.clamp(state.progress, 0, 1);
    tubeLoad = THREE.MathUtils.clamp(state.tubeLoad, 0, 1);
  };

  const update = (dt: number, elapsed: number) => {
    const cDt = Math.min(0.08, Math.max(0.001, dt));

    holderGlowMat.emissiveIntensity = THREE.MathUtils.damp(holderGlowMat.emissiveIntensity, hovered === 'tube' || runActive ? 1.1 : 0.0, 10, cDt);
    accentBandMat.emissiveIntensity = THREE.MathUtils.damp(accentBandMat.emissiveIntensity, hovered === 'optics' || runActive ? 0.55 : 0.08, 10, cDt);
    carrierGlowMat.emissiveIntensity = THREE.MathUtils.damp(carrierGlowMat.emissiveIntensity, hovered === 'screen' ? 0.55 : 0.0, 10, cDt);
    powerRingMat.emissiveIntensity = runActive ? 1.35 : hovered === 'optics' ? 1.0 : 0.45 + Math.sin(elapsed * 2.4) * 0.1;

    // FACS tube raises smoothly up onto the injection probe when hovered or running!
    const lift = runActive ? 0.14 : tubeLoad * 0.14;
    tubeGroup.position.y = THREE.MathUtils.damp(tubeGroup.position.y, 0.04 + lift, 7, cDt);

    const liquidLevel = runActive ? Math.max(0.28, 1 - runProgress * 0.62) : 1;
    liquidGroup.scale.y = THREE.MathUtils.damp(liquidGroup.scale.y, liquidLevel, 5, cDt);
    const currentTop = (baseLiquidH - 0.06) * liquidGroup.scale.y;

    // Cells swirling gently inside the FACS tube liquid
    const speed = runActive ? 2.6 : 0.45;
    const posAttr = particleGeo.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < particleCount; i++) {
      let y = posAttr.getY(i) + pVel[i] * speed * cDt;
      const x = posAttr.getX(i) + Math.sin(elapsed * 0.8 + pSeed[i]) * 0.004 * cDt;
      const z = posAttr.getZ(i) + Math.cos(elapsed * 0.7 + pSeed[i]) * 0.004 * cDt;
      if (y > Math.max(0.20, currentTop)) y = 0.07 + (i % 5) * 0.014;
      posAttr.setXYZ(i, x, y, z);
    }
    posAttr.needsUpdate = true;

    // Rising micro-bubbles inside the FACS tube
    for (let i = 0; i < bubbleCount; i++) {
      const b = bubbleData[i];
      b.y += b.speed * (runActive ? 1.9 : 0.6) * cDt;
      if (b.y > Math.max(0.18, currentTop)) b.y = 0.07;
      const wob = Math.sin(elapsed * 1.6 + b.phase) * 0.007;
      dummy.position.set(Math.cos(b.angle) * (b.radius + wob), b.y, Math.sin(b.angle) * (b.radius - wob));
      dummy.scale.setScalar(b.scale);
      dummy.updateMatrix();
      bubbles.setMatrixAt(i, dummy.matrix);
    }
    bubbles.instanceMatrix.needsUpdate = true;

    // Sample droplets aspirating UP inside the conjection/injection probe tube
    for (let i = 0; i < aspirateCount; i++) {
      const t = ((i / aspirateCount) + elapsed * (runActive ? 1.45 : 0.35)) % 1;
      dummy.position.set(0, 0.16 + t * 0.94, 0);
      dummy.scale.setScalar(runActive ? 1.0 : 0.6);
      dummy.updateMatrix();
      aspirateDots.setMatrixAt(i, dummy.matrix);
    }
    aspirateDots.instanceMatrix.needsUpdate = true;
    aspMat.opacity = runActive ? 0.95 : 0.38;
  };

  const dispose = () => {
    frontTex.dispose();
    ventTex.dispose();
    rearTex.dispose();
    plateTex.dispose();
    for (const d of disposables) d.dispose();
  };

  return {
    root,
    hitTargets,
    anchors,
    setHovered,
    applyTheme,
    update,
    setRunState,
    dispose,
  };
}
