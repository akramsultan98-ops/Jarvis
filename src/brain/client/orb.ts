"use client";

import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import type { ConnectorInfo, CoreState } from "../types.ts";

/**
 * The JARVIS neural core — a WebGL scene:
 *  - a living particle sphere (≈30k points) displaced by 3D simplex noise, reacting to voice level & state;
 *  - a brain-shaped neural graph inside it whose synapses fire pulses (faster and denser while thinking);
 *  - a silicon die below with PCB traces streaming data up a light beam into the core;
 *  - an orbit of connector nodes (memory, web, EventOps, mail…) that flash and beam when a tool runs;
 *  - drifting dust, slow camera parallax and HDR bloom.
 */

const NOISE = /* glsl */ `
vec3 mod289(vec3 x){return x-floor(x*(1.0/289.0))*289.0;}
vec4 mod289(vec4 x){return x-floor(x*(1.0/289.0))*289.0;}
vec4 permute(vec4 x){return mod289(((x*34.0)+10.0)*x);}
vec4 taylorInvSqrt(vec4 r){return 1.79284291400159-0.85373472095314*r;}
float snoise(vec3 v){
  const vec2 C=vec2(1.0/6.0,1.0/3.0); const vec4 D=vec4(0.0,0.5,1.0,2.0);
  vec3 i=floor(v+dot(v,C.yyy)); vec3 x0=v-i+dot(i,C.xxx);
  vec3 g=step(x0.yzx,x0.xyz); vec3 l=1.0-g; vec3 i1=min(g.xyz,l.zxy); vec3 i2=max(g.xyz,l.zxy);
  vec3 x1=x0-i1+C.xxx; vec3 x2=x0-i2+C.yyy; vec3 x3=x0-D.yyy;
  i=mod289(i);
  vec4 p=permute(permute(permute(i.z+vec4(0.0,i1.z,i2.z,1.0))+i.y+vec4(0.0,i1.y,i2.y,1.0))+i.x+vec4(0.0,i1.x,i2.x,1.0));
  float n_=0.142857142857; vec3 ns=n_*D.wyz-D.xzx;
  vec4 j=p-49.0*floor(p*ns.z*ns.z); vec4 x_=floor(j*ns.z); vec4 y_=floor(j-7.0*x_);
  vec4 x=x_*ns.x+ns.yyyy; vec4 y=y_*ns.x+ns.yyyy; vec4 h=1.0-abs(x)-abs(y);
  vec4 b0=vec4(x.xy,y.xy); vec4 b1=vec4(x.zw,y.zw);
  vec4 s0=floor(b0)*2.0+1.0; vec4 s1=floor(b1)*2.0+1.0; vec4 sh=-step(h,vec4(0.0));
  vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy; vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
  vec3 p0=vec3(a0.xy,h.x); vec3 p1=vec3(a0.zw,h.y); vec3 p2=vec3(a1.xy,h.z); vec3 p3=vec3(a1.zw,h.w);
  vec4 norm=taylorInvSqrt(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));
  p0*=norm.x; p1*=norm.y; p2*=norm.z; p3*=norm.w;
  vec4 m=max(0.5-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.0); m=m*m;
  return 105.0*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
}`;

const C = {
  cyan: new THREE.Color("#38e8ff"),
  blue: new THREE.Color("#3a63ff"),
  magenta: new THREE.Color("#5f7dff"),
  pink: new THREE.Color("#ff5aa8"),
  violet: new THREE.Color("#8b5cff"),
  amber: new THREE.Color("#ffb347"),
  grey: new THREE.Color("#4a5566"),
  white: new THREE.Color("#ffffff"),
};

const EQ_POINTS = 180;

export interface LabelPos {
  id: string;
  label: string;
  status: ConnectorInfo["status"];
  x: number;
  y: number;
  depth: number;
  flash: number;
}

interface Satellite {
  info: ConnectorInfo;
  mesh: THREE.Mesh;
  beam: THREE.Line;
  beamMat: THREE.ShaderMaterial;
  angle: number;
  flash: number;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

/** Pulse-carrying line material shared by synapses and PCB traces (attribute aT runs 0→1 along a path). */
function pulseMaterial(colorA: THREE.Color, colorB: THREE.Color, base: number) {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uSpeed: { value: 0.35 },
      uDensity: { value: 0.3 },
      uGain: { value: 1 },
      uBase: { value: base },
      uA: { value: colorA.clone() },
      uB: { value: colorB.clone() },
    },
    vertexShader: /* glsl */ `
      attribute float aT; attribute float aPhase;
      varying float vT; varying float vPhase;
      void main(){ vT=aT; vPhase=aPhase; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
    fragmentShader: /* glsl */ `
      uniform float uTime,uSpeed,uDensity,uGain,uBase; uniform vec3 uA,uB;
      varying float vT; varying float vPhase;
      float hash(float n){ return fract(sin(n)*43758.5453); }
      void main(){
        float cycle = uTime*uSpeed + vPhase;
        float head = fract(cycle);
        float alive = step(1.0-uDensity, hash(vPhase*91.7 + floor(cycle)*13.1));
        float pulse = smoothstep(0.09, 0.0, abs(vT-head)) * alive * uGain;
        vec3 col = mix(uA, uB, vT) * (0.55 + pulse*2.6);
        gl_FragColor = vec4(col, uBase + pulse);
      }`,
  });
}

export class NeuralCore {
  private renderer: THREE.WebGLRenderer;
  private composer: EffectComposer;
  private bloom: UnrealBloomPass;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
  private clock = new THREE.Clock();
  private core = new THREE.Group();
  private orbit = new THREE.Group();
  private sphereMat!: THREE.ShaderMaterial;
  private neuronMat!: THREE.ShaderMaterial;
  private synapseMat!: THREE.ShaderMaterial;
  private traceMat!: THREE.ShaderMaterial;
  private beamMat!: THREE.ShaderMaterial;
  private dust!: THREE.Points;
  private sats: Satellite[] = [];
  private raf = 0;
  private time = 0;
  private level = 0;
  private targetLevel = 0;
  private state: CoreState = "idle";
  private w = { listen: 0, think: 0, speak: 0, wake: 0 };
  private pointer = new THREE.Vector2();
  private parallax = new THREE.Vector2();
  private labelCb: ((l: LabelPos[]) => void) | null = null;
  private coreCb: ((c: { x: number; y: number; r: number }) => void) | null = null;
  private eq!: THREE.LineLoop;
  private eq2!: THREE.LineLoop;
  private assemble = 0;
  private bornAt = performance.now();
  private reduced: boolean;
  private disposed = false;

  constructor(private canvas: HTMLCanvasElement, opts: { low?: boolean; reducedMotion?: boolean } = {}) {
    this.reduced = Boolean(opts.reducedMotion);
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, opts.low ? 1.25 : 2));
    this.renderer.setClearColor(0x020308, 1);
    this.scene.fog = new THREE.FogExp2(0x020308, 0.045);

    this.camera.position.set(0, 0.35, 6.4);
    this.scene.add(this.core, this.orbit);
    this.core.position.y = 0.15;

    const count = opts.low ? 14000 : 30000;
    this.assemble = this.reduced ? 1 : 0;
    this.buildSphere(count);
    this.buildNeuralGraph(opts.low ? 140 : 230);
    this.buildChip();
    this.buildDust(opts.low ? 600 : 1400);
    this.orbit.position.y = this.core.position.y;
    this.orbit.rotation.x = 0.32;
    this.orbit.rotation.z = -0.06;
    const ring = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(Array.from({ length: 181 }, (_, i) => new THREE.Vector3(Math.cos((i / 180) * Math.PI * 2) * 2.2, 0, Math.sin((i / 180) * Math.PI * 2) * 2.2))),
      new THREE.LineBasicMaterial({ color: C.cyan, transparent: true, opacity: 0.16, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    this.orbit.add(ring);
    const ring2 = ring.clone();
    ring2.material = new THREE.LineBasicMaterial({ color: C.magenta, transparent: true, opacity: 0.08, blending: THREE.AdditiveBlending, depthWrite: false });
    ring2.scale.setScalar(1.12);
    ring2.rotation.z = 0.5;
    this.orbit.add(ring2);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(512, 512), 1.05, 0.62, 0.02);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    window.addEventListener("resize", this.resize);
    window.addEventListener("pointermove", this.onPointer);
    document.addEventListener("visibilitychange", this.onVisibility);
    this.resize();
  }

  // ── public API ───────────────────────────────────────────────────────────

  start() {
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
  }

  setState(s: CoreState) {
    this.state = s;
  }

  setLevel(v: number) {
    this.targetLevel = Math.max(0, Math.min(1, v));
  }

  /** A short shockwave through the core (wake word heard). */
  wake() {
    this.w.wake = 1;
  }

  /** Screen position (px) and radius of the core every frame — the HUD arcs follow it. */
  onCore(cb: (c: { x: number; y: number; r: number }) => void) {
    this.coreCb = cb;
  }

  onLabels(cb: (l: LabelPos[]) => void) {
    this.labelCb = cb;
  }

  setConnectors(list: ConnectorInfo[]) {
    for (const s of this.sats) {
      this.orbit.remove(s.mesh, s.beam);
      s.mesh.geometry.dispose();
      (s.mesh.material as THREE.Material).dispose();
      s.beam.geometry.dispose();
      s.beamMat.dispose();
    }
    this.sats = list.map((info, i) => {
      const angle = (i / list.length) * Math.PI * 2;
      const color = info.status === "online" ? C.cyan : info.status === "needs-setup" ? C.amber : C.grey;
      const mesh = new THREE.Mesh(new THREE.IcosahedronGeometry(0.055, 2), new THREE.MeshBasicMaterial({ color: color.clone().multiplyScalar(info.status === "online" ? 1.6 : info.status === "needs-setup" ? 0.1 : 0.25) }));
      const beamMat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: { uFlash: { value: 0 }, uTime: { value: 0 }, uColor: { value: (info.status === "online" ? C.cyan : C.amber).clone() } },
        vertexShader: `attribute float aT; varying float vT; void main(){ vT=aT; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}`,
        fragmentShader: `uniform float uFlash,uTime; uniform vec3 uColor; varying float vT;
          void main(){ float stream = smoothstep(0.25,0.0,abs(fract(vT*3.0 - uTime*2.5)-0.5)); float a = uFlash*(0.35+stream*0.9)*(0.3+0.7*vT) + 0.035;
          gl_FragColor=vec4(mix(uColor, vec3(1.0), uFlash*0.4)*(1.0+uFlash*2.0), a); }`,
      });
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0], 3));
      geo.setAttribute("aT", new THREE.Float32BufferAttribute([0, 1], 1));
      const beam = new THREE.Line(geo, beamMat);
      beam.frustumCulled = false;
      this.orbit.add(mesh, beam);
      return { info, mesh, beam, beamMat, angle, flash: 0 };
    });
  }

  /** Light up a connector node and its beam into the core (a tool touched that system). */
  pulse(connectorId: string) {
    const s = this.sats.find((x) => x.info.id === connectorId) ?? this.sats.find((x) => connectorId.startsWith(x.info.id));
    if (s) s.flash = 1;
    else this.w.wake = Math.max(this.w.wake, 0.6);
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    window.removeEventListener("resize", this.resize);
    window.removeEventListener("pointermove", this.onPointer);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose?.();
      const mat = m.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
      else mat?.dispose?.();
    });
    this.composer.dispose();
    this.renderer.dispose();
  }

  // ── construction ─────────────────────────────────────────────────────────

  private buildSphere(n: number) {
    const pos = new Float32Array(n * 3);
    const rand = new Float32Array(n);
    const scatter = new Float32Array(n * 3);
    const golden = Math.PI * (3 - Math.sqrt(5));
    const r = rng(7);
    for (let i = 0; i < n; i++) {
      const y = 1 - (i / (n - 1)) * 2;
      const rad = Math.sqrt(1 - y * y);
      const th = golden * i;
      const jitter = 1 + (r() - 0.5) * 0.04;
      pos.set([Math.cos(th) * rad * jitter, y * jitter, Math.sin(th) * rad * jitter], i * 3);
      rand[i] = r();
      // where each particle starts before the core assembles itself
      const d = new THREE.Vector3(r() * 2 - 1, r() * 2 - 1, r() * 2 - 1).normalize().multiplyScalar(3 + r() * 6);
      scatter.set([d.x, d.y - 1.5, d.z], i * 3);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("aRand", new THREE.BufferAttribute(rand, 1));
    geo.setAttribute("aScatter", new THREE.BufferAttribute(scatter, 3));
    this.sphereMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uLevel: { value: 0 },
        uListen: { value: 0 },
        uThink: { value: 0 },
        uSpeak: { value: 0 },
        uWake: { value: 0 },
        uAssemble: { value: 0 },
        uPixel: { value: this.renderer.getPixelRatio() },
        uCyan: { value: C.cyan },
        uMagenta: { value: C.magenta },
        uBlue: { value: C.blue },
        uViolet: { value: C.violet },
      },
      vertexShader: /* glsl */ `
        ${NOISE}
        uniform float uTime,uLevel,uListen,uThink,uSpeak,uWake,uPixel,uAssemble;
        attribute vec3 aScatter;
        uniform vec3 uCyan,uMagenta,uBlue,uViolet;
        attribute float aRand;
        varying vec3 vColor; varying float vAlpha;
        void main(){
          vec3 p = position;
          float t = uTime;
          float n1 = snoise(p*1.35 + vec3(0.0, t*0.18, t*0.12));
          float n2 = snoise(p*3.2 + vec3(t*0.45, -t*0.3, 0.0));
          float swirl = snoise(vec3(p.x*2.0 + t*1.4, p.y*6.0, p.z*2.0 - t*1.1));
          float amp = 0.07 + uLevel*(0.28 + uSpeak*0.12) + uThink*0.05 + uListen*0.04;
          float disp = n1*amp + n2*amp*0.45 + swirl*uThink*0.06;
          disp += uSpeak * sin(p.y*12.0 - t*9.0) * 0.018 * (0.5 + uLevel);
          float wave = uWake * smoothstep(0.25, 0.0, abs(fract(p.y*0.5+0.5 - (1.0-uWake)) - 0.5)) * 0.25;
          p *= 1.0 + disp + wave;
          // breathing
          p *= 1.0 + sin(t*0.9)*0.012;
          // power-on: particles fly in from a scattered cloud, each on its own delay, spiralling into place
          float ka = clamp((uAssemble - aRand*0.35) / 0.65, 0.0, 1.0);
          ka = 1.0 - pow(1.0 - ka, 3.0);
          float spin = (1.0 - ka) * 3.0;
          vec3 sc = vec3(aScatter.x*cos(spin) - aScatter.z*sin(spin), aScatter.y, aScatter.x*sin(spin) + aScatter.z*cos(spin));
          p = mix(sc, p, ka);
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          float size = (1.4 + aRand*2.2 + max(disp,0.0)*14.0 + uLevel*1.5) * uPixel;
          gl_PointSize = size * (5.5 / -mv.z);
          float k = smoothstep(-0.55, 0.65, n1 + p.y*0.35 + swirl*uThink*0.4);
          vec3 a = mix(uCyan, uBlue, 0.25 + 0.25*sin(t*0.3 + aRand*6.0));
          vec3 b = mix(uMagenta, uViolet, uThink*0.7);
          vColor = mix(a, b, k);
          vColor = mix(vColor, uCyan*1.3, uListen*0.35*(1.0-k));
          vColor *= 0.75 + max(disp,0.0)*4.0 + uLevel*0.6 + wave*3.0;
          // rim emphasis: points facing the camera edge glow more
          vec3 nrm = normalize(normalMatrix * position);
          float rim = 1.0 - abs(nrm.z);
          vAlpha = (0.25 + rim*0.75) * (0.55 + aRand*0.45);
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vColor; varying float vAlpha;
        void main(){
          float d = length(gl_PointCoord - 0.5);
          float a = smoothstep(0.5, 0.0, d); a *= a;
          gl_FragColor = vec4(vColor, a * vAlpha);
        }`,
    });
    // audio equaliser rings around the core (they bloom with your voice and JARVIS's)
    const ring = (color: THREE.Color, opacity: number) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(EQ_POINTS * 3), 3));
      const l = new THREE.LineLoop(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity, blending: THREE.AdditiveBlending, depthWrite: false }));
      l.frustumCulled = false;
      this.scene.add(l);
      return l;
    };
    this.eq = ring(C.cyan, 0.75);
    this.eq2 = ring(C.magenta, 0.45);
    const pts = new THREE.Points(geo, this.sphereMat);
    pts.frustumCulled = false;
    this.core.add(pts);
  }

  private buildNeuralGraph(n: number) {
    const r = rng(42);
    const nodes: THREE.Vector3[] = [];
    while (nodes.length < n) {
      const v = new THREE.Vector3(r() * 2 - 1, r() * 2 - 1, r() * 2 - 1);
      // two hemispheres with a fissure: reads as a brain from most angles
      const e = new THREE.Vector3(v.x / 1.0, v.y / 0.78, v.z / 0.92);
      if (e.length() > 1 || Math.abs(v.x) < 0.06) continue;
      v.multiplyScalar(0.6);
      v.x += Math.sign(v.x) * 0.03;
      nodes.push(v);
    }
    const seg: number[] = [];
    const tAttr: number[] = [];
    const phase: number[] = [];
    for (let i = 0; i < n; i++) {
      const near = nodes
        .map((p, j) => ({ j, d: p.distanceTo(nodes[i]) }))
        .filter((x) => x.j !== i && x.d < 0.32)
        .sort((a, b) => a.d - b.d)
        .slice(0, 3);
      for (const { j } of near) {
        if (j < i) continue;
        seg.push(nodes[i].x, nodes[i].y, nodes[i].z, nodes[j].x, nodes[j].y, nodes[j].z);
        tAttr.push(0, 1);
        const ph = r();
        phase.push(ph, ph);
      }
    }
    const lg = new THREE.BufferGeometry();
    lg.setAttribute("position", new THREE.Float32BufferAttribute(seg, 3));
    lg.setAttribute("aT", new THREE.Float32BufferAttribute(tAttr, 1));
    lg.setAttribute("aPhase", new THREE.Float32BufferAttribute(phase, 1));
    this.synapseMat = pulseMaterial(C.cyan, C.magenta, 0.06);
    this.core.add(new THREE.LineSegments(lg, this.synapseMat));

    const ng = new THREE.BufferGeometry().setFromPoints(nodes);
    ng.setAttribute("aRand", new THREE.Float32BufferAttribute(nodes.map(() => r()), 1));
    this.neuronMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 }, uThink: { value: 0 }, uPixel: { value: this.renderer.getPixelRatio() } },
      vertexShader: `uniform float uTime,uThink,uPixel; attribute float aRand; varying float vF;
        void main(){ vec4 mv=modelViewMatrix*vec4(position,1.0); gl_Position=projectionMatrix*mv;
          vF = 0.45 + 0.55*pow(0.5+0.5*sin(uTime*(1.5+uThink*6.0)+aRand*40.0), 6.0);
          gl_PointSize = (3.0 + vF*4.0) * uPixel * (5.0 / -mv.z); }`,
      fragmentShader: `varying float vF; void main(){ float d=length(gl_PointCoord-0.5); float a=smoothstep(0.5,0.0,d); gl_FragColor=vec4(mix(vec3(0.5,0.95,1.0), vec3(1.0,0.6,0.95), vF)*1.4, a*a*vF); }`,
    });
    this.core.add(new THREE.Points(ng, this.neuronMat));
  }

  private buildChip() {
    const chip = new THREE.Group();
    chip.position.y = -1.75;
    this.scene.add(chip);
    const half = 0.62;
    // die body + glowing outlines
    const body = new THREE.Mesh(new THREE.BoxGeometry(half * 2, 0.08, half * 2), new THREE.MeshBasicMaterial({ color: 0x050a14 }));
    chip.add(body);
    const edge = (s: number, color: THREE.Color, opacity: number) => {
      const l = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(s * 2, 0.08, s * 2)), new THREE.LineBasicMaterial({ color, transparent: true, opacity, blending: THREE.AdditiveBlending }));
      chip.add(l);
    };
    edge(half, C.cyan, 0.9);
    edge(half * 0.62, C.cyan, 0.55);
    edge(half * 0.3, C.magenta, 0.8);

    // PCB traces: Manhattan walks from pins on the die edge outwards; pulses flow in toward the core.
    const r = rng(1337);
    const seg: number[] = [];
    const tAttr: number[] = [];
    const phase: number[] = [];
    const pins = 18;
    for (let side = 0; side < 4; side++) {
      for (let k = 0; k < pins; k++) {
        const u = -half + ((k + 0.5) / pins) * half * 2;
        const dir = [new THREE.Vector2(0, 1), new THREE.Vector2(1, 0), new THREE.Vector2(0, -1), new THREE.Vector2(-1, 0)][side];
        let p = side % 2 === 0 ? new THREE.Vector2(u, dir.y * half) : new THREE.Vector2(dir.x * half, u);
        const pts = [p.clone()];
        let d = dir.clone();
        const steps = 2 + Math.floor(r() * 4);
        for (let s = 0; s < steps; s++) {
          const len = 0.12 + r() * 0.55;
          p = p.clone().add(d.clone().multiplyScalar(len));
          pts.push(p.clone());
          // turn 45° or keep going (outward bias)
          const turn = r();
          if (turn < 0.3) d = new THREE.Vector2(d.x - d.y, d.y + d.x).normalize();
          else if (turn < 0.6) d = new THREE.Vector2(d.x + d.y, d.y - d.x).normalize();
          else d = dir.clone();
        }
        let total = 0;
        const lens = pts.slice(1).map((q, i) => (total += q.distanceTo(pts[i])));
        const ph = r();
        for (let i = 1; i < pts.length; i++) {
          const a = pts[i - 1];
          const b = pts[i];
          seg.push(a.x, 0.041, a.y, b.x, 0.041, b.y);
          // t = 0 at the far end, 1 at the die: pulse heads advance with time, so data streams in toward the chip
          tAttr.push(1 - (i === 1 ? 0 : lens[i - 2]) / total, 1 - lens[i - 1] / total);
          phase.push(ph, ph);
        }
      }
    }
    const tg = new THREE.BufferGeometry();
    tg.setAttribute("position", new THREE.Float32BufferAttribute(seg, 3));
    tg.setAttribute("aT", new THREE.Float32BufferAttribute(tAttr, 1));
    tg.setAttribute("aPhase", new THREE.Float32BufferAttribute(phase, 1));
    this.traceMat = pulseMaterial(C.blue, C.cyan, 0.1);
    this.traceMat.uniforms.uDensity.value = 0.45;
    chip.add(new THREE.LineSegments(tg, this.traceMat));

    // faint grid floor
    const grid = new THREE.GridHelper(14, 56, 0x0d3a55, 0x081a2a);
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.35;
    grid.position.y = 0.0;
    chip.add(grid);

    // light beam from the die up into the core
    const beamGeo = new THREE.CylinderGeometry(0.42, 0.26, 1.15, 48, 1, true);
    this.beamMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 }, uGain: { value: 0.4 }, uColor: { value: C.cyan } },
      vertexShader: `varying vec2 vUv; void main(){ vUv=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
      fragmentShader: `uniform float uTime,uGain; uniform vec3 uColor; varying vec2 vUv;
        void main(){ float fade = smoothstep(0.0,0.25,vUv.y)*smoothstep(1.0,0.55,vUv.y);
          float lines = 0.5+0.5*sin(vUv.x*120.0); float flow = smoothstep(0.7,1.0, fract(vUv.y*4.0 - uTime*1.2));
          float edge = pow(abs(sin(vUv.x*3.14159*2.0)), 0.5);
          gl_FragColor = vec4(uColor*(0.8+flow), fade*(0.012 + lines*0.012 + flow*0.05)*uGain*(0.4+edge)); }`,
    });
    const beam = new THREE.Mesh(beamGeo, this.beamMat);
    beam.position.y = 0.6;
    chip.add(beam);
  }

  private buildDust(n: number) {
    const r = rng(99);
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) pos.set([(r() - 0.5) * 18, (r() - 0.5) * 10, (r() - 0.5) * 14 - 2], i * 3);
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    this.dust = new THREE.Points(
      g,
      new THREE.PointsMaterial({ color: 0x6fd8ff, size: 0.018, sizeAttenuation: true, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    this.scene.add(this.dust);
  }

  /** Two counter-rotating rings whose radius ripples with the voice level (idle: a slow, barely-there breath). */
  private updateEqualiser(t: number) {
    const lvl = this.level;
    const active = Math.max(this.w.listen * 0.5, this.w.speak, this.w.think * 0.35);
    const grow = this.assemble;
    const center = new THREE.Vector3();
    this.core.getWorldPosition(center);
    const q = this.camera.quaternion;
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
    const draw = (line: THREE.LineLoop, base: number, phase: number, gain: number) => {
      const pos = line.geometry.getAttribute("position") as THREE.BufferAttribute;
      for (let i = 0; i < EQ_POINTS; i++) {
        const a = (i / EQ_POINTS) * Math.PI * 2;
        const wave = Math.sin(a * 6 + t * 3 + phase) * 0.5 + Math.sin(a * 13 - t * 5.3 + phase) * 0.3 + Math.sin(a * 29 + t * 8.1) * 0.2;
        const r = (base + Math.abs(wave) * (0.02 + lvl * gain * (0.2 + active))) * grow;
        const x = Math.cos(a + t * 0.05 * (phase ? -1 : 1)) * r;
        const y = Math.sin(a + t * 0.05 * (phase ? -1 : 1)) * r;
        pos.setXYZ(i, center.x + right.x * x + up.x * y, center.y + right.y * x + up.y * y, center.z + right.z * x + up.z * y);
      }
      pos.needsUpdate = true;
      (line.material as THREE.LineBasicMaterial).opacity = (0.18 + active * 0.6 + lvl * 0.3) * (phase ? 0.6 : 1) * grow;
    };
    draw(this.eq, 1.3, 0, 1);
    draw(this.eq2, 1.38, 1.7, 0.7);
  }

  // ── loop ─────────────────────────────────────────────────────────────────

  private resize = () => {
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.composer.setSize(w, h);
    this.bloom.setSize(w, h);
    this.camera.aspect = w / h;
    // keep the whole core (and its orbit) in frame on portrait phones
    this.camera.position.z = 6.4 * Math.pow(Math.max(1, 1.0 / this.camera.aspect), 0.62);
    this.camera.updateProjectionMatrix();
  };

  private onPointer = (e: PointerEvent) => {
    this.pointer.set((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1);
  };

  private onVisibility = () => {
    if (document.hidden) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    } else {
      this.clock.getDelta();
      this.start();
    }
  };

  private frame = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.frame);
    const dt = Math.min(0.05, this.clock.getDelta()) * (this.reduced ? 0.35 : 1);
    this.time += dt;
    const t = this.time;
    const k = 1 - Math.exp(-dt * 6);
    const target = { listen: this.state === "listening" ? 1 : 0, think: this.state === "thinking" ? 1 : 0, speak: this.state === "speaking" ? 1 : 0 };
    this.w.listen += (target.listen - this.w.listen) * k;
    this.w.think += (target.think - this.w.think) * k;
    this.w.speak += (target.speak - this.w.speak) * k;
    this.w.wake = Math.max(0, this.w.wake - dt * 0.9);
    this.level += (this.targetLevel - this.level) * (1 - Math.exp(-dt * 14));

    const su = this.sphereMat.uniforms;
    su.uTime.value = t;
    su.uLevel.value = this.level;
    su.uListen.value = this.w.listen;
    su.uThink.value = this.w.think;
    su.uSpeak.value = this.w.speak;
    su.uWake.value = this.w.wake;
    // wall-clock, so the power-on takes ~2.6 s even on a slow GPU
    this.assemble = this.reduced ? 1 : Math.min(1, (performance.now() - this.bornAt) / 2600);
    su.uAssemble.value = this.assemble;
    this.updateEqualiser(t);

    this.synapseMat.uniforms.uTime.value = t;
    this.synapseMat.uniforms.uSpeed.value = 0.25 + this.w.think * 0.5 + this.w.speak * 0.2;
    this.synapseMat.uniforms.uDensity.value = 0.16 + this.w.think * 0.25 + this.level * 0.15;
    this.synapseMat.uniforms.uBase.value = 0.05 + this.w.think * 0.06;
    this.neuronMat.uniforms.uTime.value = t;
    this.neuronMat.uniforms.uThink.value = this.w.think;
    this.traceMat.uniforms.uTime.value = t;
    this.traceMat.uniforms.uSpeed.value = 0.2 + this.w.think * 0.25;
    this.traceMat.uniforms.uDensity.value = 0.25 + this.w.think * 0.2;
    this.beamMat.uniforms.uTime.value = t;
    this.beamMat.uniforms.uGain.value = 0.35 + this.w.think * 0.25 + this.level * 0.3;
    // keep the core luminous but never blown out to white by a loud room
    this.bloom.strength = Math.min(1.2, 0.8 + this.level * 0.2 + this.w.think * 0.1 + this.w.wake * 0.3);

    this.core.rotation.y += dt * (0.06 + this.w.think * 0.08);
    this.core.rotation.x = Math.sin(t * 0.21) * 0.08;
    this.orbit.rotation.y += dt * 0.06;
    this.dust.rotation.y += dt * 0.008;
    this.dust.position.y = Math.sin(t * 0.1) * 0.15;

    // camera parallax
    this.parallax.lerp(this.pointer, 1 - Math.exp(-dt * 2));
    this.camera.position.x = this.parallax.x * 0.45;
    this.camera.position.y = 0.3 - this.parallax.y * 0.25;
    this.camera.lookAt(0, this.camera.aspect < 1 ? -0.1 : -0.42, 0);

    // satellites + labels
    const labels: LabelPos[] = [];
    const tmp = new THREE.Vector3();
    for (const s of this.sats) {
      s.flash = Math.max(0, s.flash - dt * 0.8);
      const a = s.angle;
      s.mesh.position.set(Math.cos(a) * 2.2, Math.sin(t * 0.8 + a * 3) * 0.04, Math.sin(a) * 2.2);
      s.mesh.scale.setScalar((s.info.status === "online" ? 1 : 0.7) + s.flash * 1.8 + (s.info.status === "online" ? Math.sin(t * 2 + a) * 0.05 : 0));
      const pos = s.beam.geometry.getAttribute("position") as THREE.BufferAttribute;
      pos.setXYZ(0, s.mesh.position.x, s.mesh.position.y, s.mesh.position.z);
      pos.setXYZ(1, 0, 0, 0);
      pos.needsUpdate = true;
      s.beamMat.uniforms.uFlash.value = s.flash;
      s.beamMat.uniforms.uTime.value = t;
      s.mesh.getWorldPosition(tmp);
      const depth = tmp.distanceTo(this.camera.position);
      tmp.project(this.camera);
      labels.push({ id: s.info.id, label: s.info.label, status: s.info.status, x: (tmp.x * 0.5 + 0.5) * 100, y: (-tmp.y * 0.5 + 0.5) * 100, depth, flash: s.flash });
    }
    this.labelCb?.(labels);
    if (this.coreCb) {
      const c = new THREE.Vector3();
      this.core.getWorldPosition(c);
      const edge = c.clone().add(new THREE.Vector3(1.15, 0, 0).applyQuaternion(this.camera.quaternion));
      c.project(this.camera);
      edge.project(this.camera);
      const w = this.canvas.clientWidth || window.innerWidth;
      const h = this.canvas.clientHeight || window.innerHeight;
      const x = (c.x * 0.5 + 0.5) * w;
      const y = (-c.y * 0.5 + 0.5) * h;
      this.coreCb({ x, y, r: Math.abs((edge.x * 0.5 + 0.5) * w - x) });
    }
    this.composer.render(dt);
  };
}

export function webglAvailable(): boolean {
  try {
    const c = document.createElement("canvas");
    return Boolean(c.getContext("webgl2") || c.getContext("webgl"));
  } catch {
    return false;
  }
}
