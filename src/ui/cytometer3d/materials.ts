// Procedural PBR textures for the CytoFLEX-inspired 3D Flowsify cytometer (zero external asset requests).
import * as THREE from 'three';

/** Soft radial ambient-occlusion shadow grounded underneath the cytometer feet. */
export function createContactShadowTexture(): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);

  const g = ctx.createRadialGradient(size / 2, size / 2, size * 0.14, size / 2, size / 2, size * 0.49);
  g.addColorStop(0, 'rgba(15, 22, 32, 0.30)');
  g.addColorStop(0.55, 'rgba(15, 22, 32, 0.13)');
  g.addColorStop(0.85, 'rgba(15, 22, 32, 0.03)');
  g.addColorStop(1, 'rgba(15, 22, 32, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Smooth satin benchtop powder-coat texture with ultra-subtle micro-grain. */
export function createChassisGrainTexture(maxAniso: number): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size, size);

  let seed = 4219;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let y = 0; y < size; y++) {
    const shade = Math.round(248 + (rand() - 0.5) * 9);
    ctx.fillStyle = `rgb(${shade},${shade},${shade})`;
    ctx.fillRect(0, y, size, 1);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 2);
  tex.anisotropy = maxAniso;
  tex.needsUpdate = true;
  return tex;
}

/** Front fascia graphic inspired by modern compact benchtop cytometers: sweeping curved accent & circular dot motif. */
export function createFrontDoorTexture(
  baseHex: string,
  accentHex: string,
  isDark: boolean,
  maxAniso: number
): THREE.CanvasTexture {
  const w = 1024;
  const h = 512;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;

  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, w, h);

  // Subtle top bevel shade
  const topGrad = ctx.createLinearGradient(0, 0, 0, 56);
  topGrad.addColorStop(0, isDark ? 'rgba(0,0,0,0.22)' : 'rgba(0,0,0,0.055)');
  topGrad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = topGrad;
  ctx.fillRect(0, 0, w, 56);

  // Sweeping curve mask along bottom-right half for the iconic circular dot pattern
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(w * 0.06, h + 10);
  ctx.quadraticCurveTo(w * 0.48, h * 0.24, w + 10, h * 0.05);
  ctx.lineTo(w + 10, h + 10);
  ctx.closePath();
  ctx.clip();

  // Crisp subtle circular dot field inside the sweeping curve
  const dotColor = isDark ? 'rgba(180, 198, 222, 0.14)' : 'rgba(128, 138, 148, 0.24)';
  ctx.fillStyle = dotColor;
  const stepX = 54;
  const stepY = 48;
  for (let row = 0; row < 12; row++) {
    for (let col = 0; col < 22; col++) {
      const cx = col * stepX + (row % 2) * (stepX / 2) - 10;
      const cy = row * stepY + 26;
      ctx.beginPath();
      ctx.arc(cx, cy, 18.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();

  // Clean sweeping accent arc ribbon tracing the top boundary of the dot curve
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.moveTo(w * 0.06, h + 2);
  ctx.quadraticCurveTo(w * 0.48, h * 0.24, w + 8, h * 0.05);
  ctx.stroke();

  // Subtle editorial "Flowsify" wordmark etched on the clean front door
  ctx.fillStyle = isDark ? 'rgba(232, 238, 246, 0.86)' : 'rgba(70, 74, 80, 0.72)';
  ctx.font = 'italic 500 54px Georgia, "Times New Roman", serif';
  ctx.textAlign = 'center';
  ctx.fillText('Flowsify', w * 0.56, 86);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;
  tex.needsUpdate = true;
  return tex;
}

/** Side cooling louver grille texture matching sleek industrial enclosure panels. */
export function createSideVentTexture(baseHex: string, isDark: boolean, maxAniso: number): THREE.CanvasTexture {
  const w = 512;
  const h = 384;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, w, h);

  // Horizontal precision louver strip near upper side
  const slotColor = isDark ? 'rgba(0,0,0,0.45)' : 'rgba(110,118,128,0.34)';
  for (let i = 0; i < 36; i++) {
    ctx.fillStyle = slotColor;
    ctx.beginPath();
    ctx.roundRect(42 + i * 12, 118, 5, 58, 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;
  tex.needsUpdate = true;
  return tex;
}

/** Soft circular sprite texture used for suspended cells/particles inside the FACS tube and injection stream. */
export function createParticleSpriteTexture(): THREE.CanvasTexture {
  const size = 64;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(size / 2, size / 2, 1, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(255, 255, 255, 1)');
  g.addColorStop(0.35, 'rgba(255, 255, 255, 0.85)');
  g.addColorStop(0.7, 'rgba(255, 255, 255, 0.22)');
  g.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Clean rear I/O and ventilation panel texture so 360° rotation feels complete. */
export function createRearPanelTexture(isDark: boolean, maxAniso: number): THREE.CanvasTexture {
  const w = 512;
  const h = 320;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;

  ctx.fillStyle = isDark ? '#1A222D' : '#ECEAE4';
  ctx.fillRect(0, 0, w, h);

  const ventBg = isDark ? '#10151C' : '#C9C6BE';
  for (let row = 0; row < 10; row++) {
    const y = 52 + row * 19;
    ctx.fillStyle = ventBg;
    ctx.beginPath();
    ctx.roundRect(42, y, 224, 8, 4);
    ctx.fill();
  }

  ctx.fillStyle = isDark ? '#242E3C' : '#E0DDD6';
  ctx.strokeStyle = isDark ? '#354356' : '#C5C1B8';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(306, 56, 164, 96, 8);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = isDark ? '#C8D3E0' : '#403E39';
  ctx.font = 'italic 600 20px Georgia, serif';
  ctx.fillText('Flowsify', 324, 94);
  ctx.font = '500 11px ui-monospace, monospace';
  ctx.fillStyle = isDark ? '#8B9AB0' : '#6A6760';
  ctx.fillText('BENCHTOP CYTOMETER', 324, 118);
  ctx.fillText('OPTICAL BENCH', 324, 134);

  // Ports
  ctx.fillStyle = isDark ? '#0E1319' : '#B5B2AA';
  ctx.beginPath();
  ctx.roundRect(308, 198, 46, 36, 5);
  ctx.fill();
  ctx.beginPath();
  ctx.roundRect(370, 206, 32, 20, 4);
  ctx.fill();
  ctx.beginPath();
  ctx.roundRect(418, 196, 50, 40, 6);
  ctx.fill();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAniso;
  tex.needsUpdate = true;
  return tex;
}

/** Crisp 96-well plate grid texture for the frosted plate sitting on the front loader tray. */
export function createPlateTopTexture(accentHex: string): THREE.CanvasTexture {
  const w = 384;
  const h = 256;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#F5F7FA';
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = '#DCE2EA';
  ctx.lineWidth = 2;
  ctx.strokeRect(4, 4, w - 8, h - 8);

  const cols = 12;
  const rows = 8;
  const padX = 24;
  const padY = 22;
  const dx = (w - padX * 2) / (cols - 1);
  const dy = (h - padY * 2) / (rows - 1);

  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      const cx = padX + col * dx;
      const cy = padY + r * dy;
      const filled = (r * 3 + col) % 5 !== 0;
      ctx.beginPath();
      ctx.arc(cx, cy, 9.5, 0, Math.PI * 2);
      ctx.fillStyle = filled ? accentHex : '#E2E7EE';
      ctx.globalAlpha = filled ? 0.18 + ((r + col) % 4) * 0.09 : 0.7;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#C9D2DE';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
