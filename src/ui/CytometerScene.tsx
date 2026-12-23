// Interactive Three.js studio viewport holding the compact CytoFLEX-inspired Flowsify cytometer.
// The instrument stays centered and only rotates on drag or scroll.
// Module labels appear cleanly ONLY on hover/focus (never cluttering the scene at rest).
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { buildCytometerRig, CYTOMETER_MODULES, type CytometerModuleId, type CytometerRig } from './cytometer3d/model';
import { useTheme } from './theme';

export interface CytometerSceneProps {
  onSelectModule: (id: CytometerModuleId) => void;
  runState?: { active: boolean; progress: number; tubeLoad: number };
  hideLabels?: boolean;
  className?: string;
}

// Reusable module-scope math helpers (zero allocations inside the animation loop).
const _anchorWorld = new THREE.Vector3();
const _centerWorld = new THREE.Vector3();
const _proj = new THREE.Vector3();
const _centerProj = new THREE.Vector3();
const _rayMouse = new THREE.Vector2();
const _raycaster = new THREE.Raycaster();
_raycaster.layers.set(1);

function detectSoftwareGl(): boolean {
  try {
    const probe = document.createElement('canvas');
    const gl = probe.getContext('webgl2') || probe.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) ?? '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

function hasWebGl(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch {
    return false;
  }
}

export function CytometerScene({ onSelectModule, runState, hideLabels = false, className = '' }: CytometerSceneProps) {
  const { meta } = useTheme();
  const mountRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const leaderRef = useRef<SVGLineElement>(null);
  const dotRef = useRef<SVGCircleElement>(null);

  const [hovered, setHovered] = useState<CytometerModuleId | null>(null);
  const [fallback, setFallback] = useState(() => (typeof window === 'undefined' ? true : !hasWebGl()));

  const onSelectRef = useRef(onSelectModule);
  onSelectRef.current = onSelectModule;
  const hoveredRef = useRef<CytometerModuleId | null>(null);
  const metaRef = useRef(meta);
  metaRef.current = meta;
  const runStateRef = useRef(runState);
  runStateRef.current = runState;
  const rigRef = useRef<CytometerRig | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const hemiRef = useRef<THREE.HemisphereLight | null>(null);
  const keyRef = useRef<THREE.DirectionalLight | null>(null);
  const rimRef = useRef<THREE.DirectionalLight | null>(null);

  // Sync theme changes directly into the live Three.js scene with transparent backdrop so offset Flowsify text shows through.
  useEffect(() => {
    const isDark = meta.scheme === 'dark';
    if (hemiRef.current) {
      hemiRef.current.color.set(isDark ? '#9AB4D6' : '#FFFFFF');
      hemiRef.current.groundColor.set(isDark ? '#0D131B' : '#9AA1AA');
      hemiRef.current.intensity = isDark ? 0.62 : 0.66;
    }
    if (keyRef.current) {
      keyRef.current.intensity = isDark ? 2.5 : 2.75;
    }
    if (rimRef.current) {
      rimRef.current.color.set(isDark ? meta.accent : '#C8D8EC');
      rimRef.current.intensity = isDark ? 1.55 : 1.15;
    }
    rigRef.current?.applyTheme(meta);
  }, [meta]);

  useEffect(() => {
    hoveredRef.current = hovered;
    rigRef.current?.setHovered(hovered);
  }, [hovered]);

  useEffect(() => {
    if (runState) rigRef.current?.setRunState(runState);
    else rigRef.current?.setRunState({ active: false, progress: 0, tubeLoad: 0 });
  }, [runState]);

  useEffect(() => {
    if (fallback) return;
    const mount = mountRef.current;
    const stage = stageRef.current;
    if (!mount || !stage) return;

    const isSoftwareGl = detectSoftwareGl();
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    let renderer: THREE.WebGLRenderer;
    try {
      // Transparent alpha lets the subtle offset editorial "Flowsify" wordmark sit cleanly behind the 3D cytometer!
      renderer = new THREE.WebGLRenderer({
        antialias: !isSoftwareGl,
        powerPreference: 'high-performance',
        alpha: true,
      });
    } catch {
      setFallback(true);
      return;
    }

    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.04;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    mount.appendChild(renderer.domElement);

    const onContextLost = (e: Event) => {
      e.preventDefault();
      setFallback(true);
    };
    const onContextRestored = () => setFallback(false);
    renderer.domElement.addEventListener('webglcontextlost', onContextLost);
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored);

    const scene = new THREE.Scene();
    sceneRef.current = scene;

    const width = stage.clientWidth || window.innerWidth;
    const height = stage.clientHeight || window.innerHeight;
    const camera = new THREE.PerspectiveCamera(28, Math.max(0.2, width / Math.max(1, height)), 0.1, 60);

    // Compact, gallery-balanced camera distance so the cytometer has generous whitespace around it.
    const updateCameraFit = (w: number, h: number) => {
      camera.aspect = Math.max(0.2, w / Math.max(1, h));
      const aspectFactor = camera.aspect < 1.15 ? 1.15 / Math.max(0.55, camera.aspect) : 1;
      const dist = 10.6 * Math.min(1.55, aspectFactor);
      camera.position.set(0, 2.75 * Math.min(1.2, aspectFactor), dist);
      camera.lookAt(0, 1.32, 0);
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    };
    updateCameraFit(width, height);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    pmrem.dispose();

    const isDarkInit = metaRef.current.scheme === 'dark';
    // Disciplined hemisphere fill keeps shaded faces & recessed crevices richly sculpted instead of flat.
    const hemi = new THREE.HemisphereLight(
      isDarkInit ? '#9AB4D6' : '#FFFFFF',
      isDarkInit ? '#0D131B' : '#9AA1AA',
      isDarkInit ? 0.62 : 0.66
    );
    scene.add(hemi);
    hemiRef.current = hemi;

    // Strong directional key light from upper right-front creates clear tonal separation between planes.
    const key = new THREE.DirectionalLight('#FFFBF4', isDarkInit ? 2.5 : 2.75);
    key.position.set(6.2, 8.2, 5.4);
    if (!isSoftwareGl) {
      key.castShadow = true;
      key.shadow.mapSize.set(1024, 1024);
      key.shadow.camera.near = 1;
      key.shadow.camera.far = 24;
      key.shadow.camera.left = -4.2;
      key.shadow.camera.right = 4.2;
      key.shadow.camera.top = 4.2;
      key.shadow.camera.bottom = -4.2;
      key.shadow.bias = -0.0005;
      key.shadow.normalBias = 0.02;
    }
    scene.add(key);
    keyRef.current = key;

    // Sharp cool rim light separates the instrument silhouette cleanly from the background.
    const rim = new THREE.DirectionalLight(isDarkInit ? metaRef.current.accent : '#C8D8EC', isDarkInit ? 1.55 : 1.15);
    rim.position.set(-5.8, 4.4, -4.8);
    scene.add(rim);
    rimRef.current = rim;

    const rig = buildCytometerRig({
      isSoftwareGl,
      maxAnisotropy: renderer.capabilities.getMaxAnisotropy(),
      initialTheme: metaRef.current,
    });
    scene.add(rig.root);
    rigRef.current = rig;
    rig.setHovered(hoveredRef.current);
    if (runStateRef.current) rig.setRunState(runStateRef.current);

    if (!isSoftwareGl) renderer.compile(scene, camera);

    // Classic 3/4 view matching the CytoFLEX reference angle (shows plate loader + FACS tube bay clearly!)
    let targetYaw = -0.38;
    let targetPitch = 0.06;
    let currentYaw = targetYaw;
    let currentPitch = targetPitch;
    let dragging = false;
    let dragMoved = false;
    let lastX = 0;
    let lastY = 0;
    let lastRaycast = 0;

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      dragging = true;
      dragMoved = false;
      lastX = e.clientX;
      lastY = e.clientY;
      stage.setPointerCapture?.(e.pointerId);
      stage.style.cursor = 'grabbing';
    };

    const onPointerMove = (e: PointerEvent) => {
      if (dragging) {
        const dx = e.clientX - lastX;
        const dy = e.clientY - lastY;
        if (Math.abs(dx) + Math.abs(dy) > 2) dragMoved = true;
        lastX = e.clientX;
        lastY = e.clientY;
        targetYaw += dx * 0.0085;
        targetPitch = THREE.MathUtils.clamp(targetPitch + dy * 0.005, -0.26, 0.50);
        return;
      }

      const now = performance.now();
      if (now - lastRaycast < 40) return;
      lastRaycast = now;
      const rect = renderer.domElement.getBoundingClientRect();
      _rayMouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      _rayMouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      _raycaster.setFromCamera(_rayMouse, camera);
      const hits = _raycaster.intersectObjects(rig.hitTargets, false);
      const hitId = hits.length > 0 ? (hits[0].object.userData.moduleId as CytometerModuleId) : null;
      if (hitId !== hoveredRef.current) {
        hoveredRef.current = hitId;
        rig.setHovered(hitId);
        setHovered(hitId);
      }
      stage.style.cursor = hitId ? 'pointer' : 'grab';
    };

    const onPointerUp = (e: PointerEvent) => {
      const wasDrag = dragging && dragMoved;
      dragging = false;
      stage.releasePointerCapture?.(e.pointerId);
      stage.style.cursor = hoveredRef.current ? 'pointer' : 'grab';

      if (!wasDrag) {
        const rect = renderer.domElement.getBoundingClientRect();
        _rayMouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        _rayMouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
        _raycaster.setFromCamera(_rayMouse, camera);
        const hits = _raycaster.intersectObjects(rig.hitTargets, false);
        if (hits.length > 0) {
          onSelectRef.current(hits[0].object.userData.moduleId as CytometerModuleId);
        }
      }
    };

    const onPointerLeave = () => {
      dragging = false;
      if (hoveredRef.current) {
        hoveredRef.current = null;
        rig.setHovered(null);
        setHovered(null);
      }
      stage.style.cursor = 'grab';
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      targetYaw += delta * 0.0028;
    };

    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    renderer.domElement.addEventListener('pointerleave', onPointerLeave);
    stage.addEventListener('wheel', onWheel, { passive: false });

    const onResize = () => {
      updateCameraFit(stage.clientWidth || window.innerWidth, stage.clientHeight || window.innerHeight);
    };
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    ro?.observe(stage);
    window.addEventListener('resize', onResize, { passive: true });

    // Project ONLY the currently hovered module's label & leader line (clean scene at rest!).
    const updateHoverTip = () => {
      const tip = tipRef.current;
      const line = leaderRef.current;
      const dot = dotRef.current;
      const activeId = hoveredRef.current;
      if (!tip || !line || !dot || !activeId) return;

      const w = stage.clientWidth || window.innerWidth;
      const h = stage.clientHeight || window.innerHeight;
      _centerWorld.set(0, 1.3, 0);
      _centerProj.copy(_centerWorld).project(camera);
      const cx = ((_centerProj.x + 1) / 2) * w;
      const cy = (-(_centerProj.y - 1) / 2) * h;

      rig.anchors[activeId].getWorldPosition(_anchorWorld);
      _proj.copy(_anchorWorld).project(camera);
      const ax = ((_proj.x + 1) / 2) * w;
      const ay = (-(_proj.y - 1) / 2) * h;

      let dx = ax - cx;
      let dy = ay - cy;
      const len = Math.hypot(dx, dy) || 1;
      dx /= len;
      dy /= len;

      const outDist = Math.min(120, Math.max(76, w * 0.08));
      let lx = ax + dx * outDist;
      let ly = ay + dy * (outDist * 0.7);
      if (activeId === 'optics' && dy > -0.2) ly -= 54;

      lx = Math.max(96, Math.min(w - 96, lx));
      ly = Math.max(76, Math.min(h - 76, ly));

      tip.style.transform = `translate3d(${lx.toFixed(1)}px, ${ly.toFixed(1)}px, 0) translate(-50%, -50%)`;
      line.setAttribute('x1', ax.toFixed(1));
      line.setAttribute('y1', ay.toFixed(1));
      line.setAttribute('x2', lx.toFixed(1));
      line.setAttribute('y2', ly.toFixed(1));
      dot.setAttribute('cx', ax.toFixed(1));
      dot.setAttribute('cy', ay.toFixed(1));
    };

    let frameId = 0;
    let disposed = false;
    let lastTime = performance.now();
    let elapsed = 0;

    const afterDraw = (cb: () => void) => {
      const gl = renderer.getContext() as WebGL2RenderingContext | null;
      if (!gl || typeof gl.fenceSync !== 'function') {
        frameId = window.setTimeout(cb, 80);
        return;
      }
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (disposed) {
          if (sync) gl.deleteSync(sync);
          return;
        }
        const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
        if (state === gl.UNSIGNALED) {
          frameId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameId = window.setTimeout(cb, 80);
        }
      };
      frameId = window.setTimeout(poll, 5);
    };

    const tick = () => {
      if (disposed) return;
      const now = performance.now();
      const dt = Math.min(0.08, (now - lastTime) / 1000);
      lastTime = now;
      elapsed += dt;

      const dampLambda = isSoftwareGl || reduceMotion ? 24 : 7.5;
      currentYaw = THREE.MathUtils.damp(currentYaw, targetYaw, dampLambda, dt);
      currentPitch = THREE.MathUtils.damp(currentPitch, targetPitch, dampLambda, dt);
      rig.root.rotation.y = currentYaw;
      rig.root.rotation.x = currentPitch;

      rig.update(reduceMotion ? 0 : dt, elapsed);
      rig.root.updateMatrixWorld();
      renderer.render(scene, camera);
      updateHoverTip();

      if (isSoftwareGl) afterDraw(tick);
      else frameId = requestAnimationFrame(tick);
    };

    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      ro?.disconnect();
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerleave', onPointerLeave);
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost);
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored);
      stage.removeEventListener('wheel', onWheel);
      rig.dispose();
      envTex.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
      rigRef.current = null;
      sceneRef.current = null;
    };
  }, [fallback]);

  const activeMod = hovered ? CYTOMETER_MODULES.find((m) => m.id === hovered) : null;

  if (fallback) {
    return (
      <div className={`cs-fallback${className ? ` ${className}` : ''}`}>
        <div className="cs-fallback-card">
          <div className="cs-fallback-title">Flowsify</div>
          <div className="cs-fallback-actions">
            {CYTOMETER_MODULES.map((m) => (
              <button key={m.id} type="button" className="cs-label-btn static" onClick={() => onSelectModule(m.id)}>
                <span className="cs-label-title">{m.label}</span>
                <span className="cs-label-hint">{m.hint}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`cs-stage${className ? ` ${className}` : ''}`} ref={stageRef} aria-label="Interactive 3D flow cytometer. Drag or scroll to rotate.">
      <div className="cs-canvas-mount" ref={mountRef} />

      {/* Hover-only projected callout (clean, zero clutter at rest) */}
      {!hideLabels && activeMod && (
        <>
          <svg className="cs-leaders" aria-hidden="true">
            <g className="is-active">
              <line ref={leaderRef} className="cs-leader-line" />
              <circle ref={dotRef} r={4.2} className="cs-leader-dot" />
            </g>
          </svg>
          <div ref={tipRef} className="cs-hover-tip" role="tooltip">
            <span className="cs-label-title">{activeMod.label}</span>
            <span className="cs-label-hint">{activeMod.hint}</span>
          </div>
        </>
      )}

      {/* Keyboard-accessible invisible triggers for screen readers & Tab navigation (highlight matching 3D section!) */}
      {!hideLabels && (
        <div className="cs-a11y-dock" aria-label="Instrument sections">
          {CYTOMETER_MODULES.map((m) => (
            <button
              key={m.id}
              type="button"
              className="cs-a11y-btn"
              onMouseEnter={() => setHovered(m.id)}
              onMouseLeave={() => setHovered((prev) => (prev === m.id ? null : prev))}
              onFocus={() => setHovered(m.id)}
              onBlur={() => setHovered((prev) => (prev === m.id ? null : prev))}
              onClick={() => onSelectModule(m.id)}
            >
              {m.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
