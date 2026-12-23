// Editable HTML + GSAP timeline exporter & project writer for reanimate.motion-scene.v1 (P4-4..P4-6).
// Exports independent replaceable target layers, separate camera parent layer (#camera-layer) and
// screen HUD layer (#screen-layer), deterministic GSAP timelines with exact random seek consistency,
// editable amplitude & color/graphic variables, and optional textured verification background.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, writeJson } from "./lib.ts";

export interface MotionSceneExportOptions {
  compositionId?: string;
  bgColor?: string;
  amplitudeScale?: number;
  sourceNote?: string;
  motionSceneFile?: string;
  texturedBackground?: boolean;
  recolorPalette?: Record<string, string>;
}

const DEFAULT_PALETTE = [
  "#f59322", // warm amber
  "#0ec9c1", // cyan teal
  "#c179f2", // violet
  "#4ade80", // emerald
  "#f43f5e", // rose
  "#38bdf8", // sky
];

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function buildCurveSpecForJs(curve: any, pressAnalysis: any, fallbackVal: number, totalDurMs: number) {
  if (!curve || curve.modelChoice === "unobservable" || curve.modelChoice === "insufficient_data") {
    return { mode: "constant", value: fallbackVal };
  }
  if (curve.modelChoice === "static") {
    return { mode: "constant", value: Number(curve.steadyValue ?? fallbackVal) };
  }
  if (curve.modelChoice === "damped-spring" && curve.physicalParams && pressAnalysis?.detected) {
    const pp = curve.physicalParams;
    return {
      mode: "press-spring",
      steady: Number(pp.steadyValue ?? 1.0),
      pressStartS: +(Number(pressAnalysis.pressStartMs ?? 0) / 1000).toFixed(5),
      holdStartS: +(Number(pressAnalysis.holdStartMs ?? 0) / 1000).toFixed(5),
      releaseS: +(Number(pp.releaseTimeMs ?? pressAnalysis.releaseMs ?? 0) / 1000).toFixed(5),
      endS: +(totalDurMs / 1000).toFixed(5),
      minScale: Number(pressAnalysis.minScale ?? 0.8),
      alpha: Number(pp.dampingRateAlpha),
      omegaD: Number(pp.dampedAngularFreqRadS),
      coeffA: Number(pp.coeffA),
      coeffB: Number(pp.coeffB),
    };
  }
  if (curve.modelChoice === "monotonic" && curve.monotonicModel) {
    const mm = curve.monotonicModel;
    if (pressAnalysis?.detected && curve.steadyValue != null) {
      return {
        mode: "press-monotonic",
        steady: Number(curve.steadyValue),
        pressStartS: +(Number(pressAnalysis.pressStartMs ?? 0) / 1000).toFixed(5),
        holdStartS: +(Number(pressAnalysis.holdStartMs ?? 0) / 1000).toFixed(5),
        releaseS: +(Number(pressAnalysis.releaseMs ?? 0) / 1000).toFixed(5),
        releaseDurS: +(Math.max(1, Number(mm.durationMs ?? 200)) / 1000).toFixed(5),
        minScale: Number(pressAnalysis.minScale ?? 0.8),
        ease: String(mm.gsapEase || "power1.out"),
      };
    }
    return {
      mode: "monotonic",
      startS: +(Number(mm.activeStartMs ?? mm.startMs ?? 0) / 1000).toFixed(5),
      durS: +(Math.max(1, Number(mm.durationMs ?? 1)) / 1000).toFixed(5),
      from: Number(mm.fromValue ?? fallbackVal),
      to: Number(mm.toValue ?? fallbackVal),
      ease: String(mm.gsapEase || "none"),
    };
  }
  // Fallback: dense sampled keyframes (strictly from observed/fitted sequence, preserving provenance)
  const samples = Array.isArray(curve.sampled) && curve.sampled.length >= 2
    ? curve.sampled.map((s: any) => [+(Number(s.tMs) / 1000).toFixed(5), Number(s.value)])
    : Array.isArray(curve.piecewiseKeyframes) && curve.piecewiseKeyframes.length >= 2
      ? curve.piecewiseKeyframes.map((k: any) => [+(Number(k.tMs) / 1000).toFixed(5), Number(k.value)])
      : [[0, fallbackVal], [+(totalDurMs / 1000).toFixed(5), fallbackVal]];
  return { mode: "samples", samples };
}

function buildCameraKeyframes(sceneDoc: any): {
  active: boolean;
  samples: { tS: number; x: number; y: number; scale: number; angleDeg: number }[];
} {
  const frames: any[] = Array.isArray(sceneDoc.frames) ? sceneDoc.frames : [];
  const valid: { tS: number; x: number; y: number; scale: number; angleDeg: number }[] = [];
  let prevAngle: number | null = null;
  for (const f of frames) {
    const mat = f?.camera?.matrix ?? (Array.isArray(f?.camera) ? f.camera : null);
    if (!Array.isArray(mat) || mat.length !== 6) continue;
    const [a, , tx, b, , ty] = mat.map(Number);
    if (![a, b, tx, ty].every(Number.isFinite)) continue;
    const sc = Math.hypot(a, b);
    let ang = (Math.atan2(b, a) * 180) / Math.PI;
    if (prevAngle !== null) {
      const d = ((ang - prevAngle + 180) % 360 + 360) % 360 - 180;
      ang = prevAngle + d;
    }
    prevAngle = ang;
    valid.push({
      tS: +(Number(f.localTimeMs ?? f.sourceTimeMs ?? 0) / 1000).toFixed(5),
      x: +tx.toFixed(4),
      y: +ty.toFixed(4),
      scale: +sc.toFixed(6),
      angleDeg: +ang.toFixed(4),
    });
  }
  const active =
    valid.length >= 2 &&
    (Math.max(...valid.map((v) => Math.abs(v.x))) > 0.5 ||
      Math.max(...valid.map((v) => Math.abs(v.y))) > 0.5 ||
      Math.max(...valid.map((v) => Math.abs(v.scale - 1))) > 0.005 ||
      Math.max(...valid.map((v) => Math.abs(v.angleDeg))) > 0.3);
  return { active, samples: valid };
}

export function buildMotionSceneManifest(sceneDoc: any, opts: MotionSceneExportOptions = {}) {
  const width = Number(sceneDoc.video?.width || 480);
  const height = Number(sceneDoc.video?.height || 270);
  const fps = Math.max(1, Math.round(Number(sceneDoc.video?.nominalFps || sceneDoc.video?.measuredFps || 30)));
  const totalDurationMs = Math.round(Number(sceneDoc.video?.durationMs || (sceneDoc.video?.frameCount || 90) * (1000 / fps)));
  const targetOrder: string[] = Array.isArray(sceneDoc.targetOrder)
    ? sceneDoc.targetOrder
    : Object.keys(sceneDoc.targets || {});

  const cam = buildCameraKeyframes(sceneDoc);
  const hasObservableCamera =
    sceneDoc.camera?.status === "observable" ||
    (Array.isArray(sceneDoc.frames) && sceneDoc.frames.some((f: any) => Array.isArray(f?.camera?.matrix ?? f?.camera)));
  const useTexturedBg = opts.texturedBackground !== undefined ? opts.texturedBackground : hasObservableCamera;

  const exportedTargets = targetOrder.map((tid, idx) => {
    const tDoc = sceneDoc.targets[tid];
    const roi: [number, number, number, number] = tDoc.roi || [0, 0, 52, 36];
    const w = Math.max(4, Number(roi[2]));
    const h = Math.max(4, Number(roi[3]));
    const cx0 = Number(roi[0]) + w * 0.5;
    const cy0 = Number(roi[1]) + h * 0.5;
    const resolvedSpace = String(tDoc.resolvedSpace || tDoc.requestedSpace || "screen");
    const layer: "world" | "screen" = resolvedSpace === "world" && hasObservableCamera ? "world" : "screen";
    const useLocal = layer === "world" && tDoc.curves?.coordinateBasis === "local";

    const color = opts.recolorPalette?.[tid] || DEFAULT_PALETTE[idx % DEFAULT_PALETTE.length];
    const curves = tDoc.curves || {};
    const pa = tDoc.pressAnalysis || null;

    // Preserve occlusion / non-tracked intervals in provenance (never counted as measured observations!)
    const obs: any[] = Array.isArray(tDoc.observations) ? tDoc.observations : [];
    const predictedIntervals: { startFrame: number; endFrame: number; startS: number; endS: number; reason: string }[] = [];
    let curStart: number | null = null;
    let curStartMs = 0;
    let curReason = "";
    for (let oi = 0; oi < obs.length; oi++) {
      const o = obs[oi];
      if (o.status !== "tracked" && o.status !== "shot_outside") {
        if (curStart === null) {
          curStart = Number(o.frame);
          curStartMs = Number(o.localTimeMs ?? o.sourceTimeMs ?? 0);
          curReason = String(o.reason || "unknown");
        }
      } else if (curStart !== null) {
        const prevO = obs[oi - 1];
        const endMs = Number(prevO?.localTimeMs ?? prevO?.sourceTimeMs ?? curStartMs);
        predictedIntervals.push({
          startFrame: curStart,
          endFrame: Number(prevO?.frame ?? curStart),
          startS: +(curStartMs / 1000).toFixed(5),
          endS: +(endMs / 1000).toFixed(5),
          reason: curReason,
        });
        curStart = null;
      }
    }
    if (curStart !== null && obs.length) {
      const lastO = obs[obs.length - 1];
      const endMs = Number(lastO.localTimeMs ?? lastO.sourceTimeMs ?? curStartMs);
      predictedIntervals.push({
        startFrame: curStart,
        endFrame: Number(lastO.frame),
        startS: +(curStartMs / 1000).toFixed(5),
        endS: +(endMs / 1000).toFixed(5),
        reason: curReason,
      });
    }

    // Track visibility span (for targets born after frame 0 or hidden behind occluders)
    const firstTracked = obs.find((o) => o.status === "tracked");
    const initLocalPose = useLocal && firstTracked?.local ? firstTracked.local : firstTracked?.screen;
    const initX = Number(initLocalPose?.x ?? cx0);
    const initY = Number(initLocalPose?.y ?? cy0);
    const initScale = Number(initLocalPose?.scale ?? 1.0);
    const initAngle = Number(initLocalPose?.angleDeg ?? 0.0);

    return {
      id: tid,
      domId: `target-${sanitizeId(tid)}`,
      layer,
      resolvedSpace,
      zIndex: layer === "screen" ? 100 + idx : 10 + idx,
      roi,
      width: w,
      height: h,
      initFrame: Number(tDoc.initFrame ?? 0),
      activeShotId: String(tDoc.activeShotId || "shot-0"),
      color,
      assetType: "procedural-geometric-proxy",
      orientationObservable: Boolean(tDoc.observability?.orientationObservable ?? true),
      initialPose: { x: initX, y: initY, scale: initScale, angleDeg: initAngle },
      curves: {
        x: buildCurveSpecForJs(curves.x, null, initX, totalDurationMs),
        y: buildCurveSpecForJs(curves.y, null, initY, totalDurationMs),
        scale: buildCurveSpecForJs(curves.scale, pa, initScale, totalDurationMs),
        angleDeg: buildCurveSpecForJs(curves.angleDeg, null, initAngle, totalDurationMs),
      },
      pressAnalysis: pa,
      predictedIntervals,
    };
  });

  return {
    schema: "reanimate.hyperframes.motion-scene.manifest.v1",
    generatedAt: new Date().toISOString(),
    compositionId: String(opts.compositionId || "main"),
    inputResolution: { width, height },
    timebase: {
      fps,
      totalDurationMs,
      expectedFrames: Math.round((totalDurationMs / 1000) * fps),
      lastFrameDurationMs: Number(sceneDoc.video?.lastFrameDurationMs ?? +(1000 / fps).toFixed(3)),
      isVariableFrameRate: Boolean(sceneDoc.video?.isVariableFrameRate),
    },
    camera: {
      observable: hasObservableCamera,
      active: cam.active,
      texturedBackground: useTexturedBg,
      keyframeCount: cam.samples.length,
      samples: cam.samples,
    },
    targets: exportedTargets,
    theme: {
      background: String(opts.bgColor || "#2a2a2a"),
      amplitudeScale: Number(opts.amplitudeScale ?? 1.0),
    },
    provenance: {
      mode: "automatic",
      sourceNote: String(opts.sourceNote || (opts.motionSceneFile ? `motion-scene:${opts.motionSceneFile}` : "motion-scene")),
      motionSceneFile: opts.motionSceneFile || null,
      assetMode: "procedural-geometric-proxy",
      note: "Original ad artwork is absent; editable asymmetric geometric SVG proxies preserve anchor, z-order, scale, and orientation for motion verification.",
      upstreamProvenance: sceneDoc.provenance || null,
    },
  };
}

export function renderMotionSceneHtml(manifest: any): string {
  const width = manifest.inputResolution.width;
  const height = manifest.inputResolution.height;
  const fps = manifest.timebase.fps;
  const totalDurS = +(manifest.timebase.totalDurationMs / 1000).toFixed(4);
  const compId = manifest.compositionId || "main";

  const varDecls: any[] = [
    { id: "bgColor", type: "string", label: "Background Color", default: manifest.theme.background },
    { id: "amplitudeScale", type: "number", label: "Press / Bounce Amplitude Multiplier", default: manifest.theme.amplitudeScale ?? 1.0 },
  ];
  const defaults: Record<string, any> = {
    bgColor: manifest.theme.background,
    amplitudeScale: manifest.theme.amplitudeScale ?? 1.0,
  };
  for (const t of manifest.targets) {
    const varKey = `color_${sanitizeId(t.id)}`;
    varDecls.push({ id: varKey, type: "string", label: `Target ${t.id} Fill Color`, default: t.color });
    defaults[varKey] = t.color;
  }

  const worldTargets = manifest.targets.filter((t: any) => t.layer === "world");
  const screenTargets = manifest.targets.filter((t: any) => t.layer !== "world");

  const renderTargetMarkup = (t: any) => {
    const w = t.width;
    const h = t.height;
    const varKey = `color_${sanitizeId(t.id)}`;
    // Asymmetric fiducial proxy SVG (replaceable graphic slot with crisp corner-safe registration markers)
    const svg = t.orientationObservable
      ? `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg" style="display:block;">
          <rect x="0" y="0" width="${w}" height="${h}" fill="var(--${varKey})" />
          <circle cx="${(w * 0.5 - 15).toFixed(2)}" cy="${(h * 0.5 - 8).toFixed(2)}" r="5" fill="#ffffff" />
          <rect x="${(w * 0.5 + 8).toFixed(2)}" y="${(h * 0.5 + 7).toFixed(2)}" width="11" height="4" fill="#ffffff" />
          <rect x="${(w * 0.5 - 6).toFixed(2)}" y="${(h * 0.5 - 3).toFixed(2)}" width="23" height="6" fill="#191f2a" />
        </svg>`
      : `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg" style="display:block;">
          <circle cx="${(w * 0.5).toFixed(2)}" cy="${(h * 0.5).toFixed(2)}" r="${(Math.min(w, h) * 0.48).toFixed(2)}" fill="var(--${varKey})" />
        </svg>`;
    return `        <div id="${t.domId}" class="motion-target" data-target-id="${t.id}" data-space="${t.layer}" style="width:${w}px;height:${h}px;z-index:${t.zIndex};">${svg}</div>`;
  };

  const cssVars = manifest.targets
    .map((t: any) => `        --color_${sanitizeId(t.id)}: ${t.color};`)
    .join("\n");

  const sceneRuntimePayload = JSON.stringify({
    width,
    height,
    totalDurS,
    camera: manifest.camera,
    targets: manifest.targets.map((t: any) => ({
      id: t.id,
      domId: t.domId,
      varKey: `color_${sanitizeId(t.id)}`,
      layer: t.layer,
      width: t.width,
      height: t.height,
      initialPose: t.initialPose,
      curves: t.curves,
      hiddenIntervals: (t.predictedIntervals || [])
        .filter((iv: any) => iv.reason === "target_occluded" || iv.reason === "target_not_appeared" || iv.reason === "target_left_frame")
        .map((iv: any) => [iv.startS, iv.endS]),
    })),
  });

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${width}, height=${height}" />
    <title>Reanimate · HyperFrames Motion Scene Rebuild</title>
    <!-- GSAP 3.14.2 (Standard "No Charge" License, Copyright GreenSock; served locally by HyperFrames) -->
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>
    <style>
      :root {
        --bg-color: ${manifest.theme.background};
${cssVars}
      }
      * { box-sizing: border-box; }
      body { margin: 0; background: var(--bg-color); overflow: hidden; }
      #root {
        position: relative;
        width: ${width}px;
        height: ${height}px;
        background: var(--bg-color);
        overflow: hidden;
      }
      #camera-layer {
        position: absolute;
        left: 0;
        top: 0;
        width: ${width}px;
        height: ${height}px;
      }
      #world-bg {
        position: absolute;
        left: 0;
        top: 0;
        width: ${width}px;
        height: ${height}px;
        display: block;
      }
      #screen-layer {
        position: absolute;
        left: 0;
        top: 0;
        width: ${width}px;
        height: ${height}px;
        pointer-events: none;
      }
      .motion-target {
        position: absolute;
        left: 0;
        top: 0;
      }
    </style>
  </head>
  <body>
    <div
      id="root"
      data-composition-id="${compId}"
      data-start="0"
      data-width="${width}"
      data-height="${height}"
      data-fps="${fps}"
      data-duration="${totalDurS}"
      data-composition-variables='${JSON.stringify(varDecls).replace(/'/g, "&apos;")}'
    >
      <div id="camera-layer" class="clip" data-start="0" data-duration="${totalDurS}">
        <canvas id="world-bg" width="${width}" height="${height}"></canvas>
${worldTargets.map(renderTargetMarkup).join("\n")}
      </div>
      <div id="screen-layer" class="clip" data-start="0" data-duration="${totalDurS}">
${screenTargets.map(renderTargetMarkup).join("\n")}
      </div>
    </div>
    <script>
      const defaults = ${JSON.stringify(defaults)};
      const runtimeVars = (window.__hyperframes && typeof window.__hyperframes.getVariables === "function")
        ? Object.assign({}, defaults, window.__hyperframes.getVariables() || {})
        : defaults;

      document.documentElement.style.setProperty("--bg-color", runtimeVars.bgColor);
      const scene = ${sceneRuntimePayload};
      const ampScale = Number(runtimeVars.amplitudeScale ?? 1.0);
      for (const t of scene.targets) {
        if (runtimeVars[t.varKey]) {
          document.documentElement.style.setProperty("--" + t.varKey, runtimeVars[t.varKey]);
        }
      }

      // Draw deterministic procedural textured background inside #camera-layer when camera is observable
      // (allows independent camera re-estimation from rendered frames!)
      (function paintBackground() {
        const cv = document.getElementById("world-bg");
        if (!cv) return;
        const ctx = cv.getContext("2d");
        if (!ctx) return;
        if (!scene.camera.texturedBackground) {
          ctx.fillStyle = runtimeVars.bgColor || "#2a2a2a";
          ctx.fillRect(0, 0, scene.width, scene.height);
          return;
        }
        const img = ctx.createImageData(scene.width, scene.height);
        const d = img.data;
        for (let y = 0; y < scene.height; y++) {
          const row = Math.floor(y / 13);
          for (let x = 0; x < scene.width; x++) {
            const col = Math.floor(x / 13);
            const seed = Math.imul(col, 73856093) ^ Math.imul(row, 19349663);
            const luma = (Math.imul(seed ^ (seed >>> 13), 1597334677) >>> 26);
            const p = (y * scene.width + x) * 4;
            d[p] = 18 + luma;
            d[p + 1] = 30 + luma;
            d[p + 2] = 48 + luma;
            d[p + 3] = 255;
          }
        }
        ctx.putImageData(img, 0, 0);
      })();

      function interpSamples(samples, tS) {
        if (!samples || !samples.length) return 0;
        if (tS <= samples[0][0]) return samples[0][1];
        const last = samples[samples.length - 1];
        if (tS >= last[0]) return last[1];
        let lo = 0, hi = samples.length - 1;
        while (lo + 1 < hi) {
          const mid = (lo + hi) >> 1;
          if (samples[mid][0] <= tS) lo = mid; else hi = mid;
        }
        const a = samples[lo], b = samples[hi];
        const dt = b[0] - a[0];
        if (dt <= 1e-9) return a[1];
        return a[1] + (b[1] - a[1]) * ((tS - a[0]) / dt);
      }

      function interpCamera(samples, tS) {
        if (!samples || !samples.length) return { x: 0, y: 0, scale: 1, angleDeg: 0 };
        if (tS <= samples[0].tS) return samples[0];
        const last = samples[samples.length - 1];
        if (tS >= last.tS) return last;
        let lo = 0, hi = samples.length - 1;
        while (lo + 1 < hi) {
          const mid = (lo + hi) >> 1;
          if (samples[mid].tS <= tS) lo = mid; else hi = mid;
        }
        const a = samples[lo], b = samples[hi];
        const dt = b.tS - a.tS;
        if (dt <= 1e-9) return a;
        const u = (tS - a.tS) / dt;
        return {
          x: a.x + (b.x - a.x) * u,
          y: a.y + (b.y - a.y) * u,
          scale: a.scale + (b.scale - a.scale) * u,
          angleDeg: a.angleDeg + (b.angleDeg - a.angleDeg) * u,
        };
      }

      function evalCurveAt(spec, tS, ampScaleVal) {
        if (!spec || spec.mode === "constant") return spec ? spec.value : 0;
        if (spec.mode === "press-spring") {
          const steady = spec.steady;
          const targetMin = steady + (spec.minScale - steady) * ampScaleVal;
          if (tS <= spec.pressStartS) return steady;
          if (tS < spec.holdStartS) {
            const u = (tS - spec.pressStartS) / Math.max(1e-6, spec.holdStartS - spec.pressStartS);
            return steady + (targetMin - steady) * u;
          }
          if (tS <= spec.releaseS) return targetMin;
          const dt = tS - spec.releaseS;
          const osc = Math.exp(-spec.alpha * dt) * (spec.coeffA * Math.cos(spec.omegaD * dt) + spec.coeffB * Math.sin(spec.omegaD * dt));
          return steady + osc * ampScaleVal;
        }
        if (spec.mode === "press-monotonic") {
          const steady = spec.steady;
          const targetMin = steady + (spec.minScale - steady) * ampScaleVal;
          if (tS <= spec.pressStartS) return steady;
          if (tS < spec.holdStartS) {
            const u = (tS - spec.pressStartS) / Math.max(1e-6, spec.holdStartS - spec.pressStartS);
            return steady + (targetMin - steady) * u;
          }
          if (tS <= spec.releaseS) return targetMin;
          const easeFn = gsap.parseEase(spec.ease || "power1.out") || ((p) => p);
          const u = Math.max(0, Math.min(1, (tS - spec.releaseS) / Math.max(1e-6, spec.releaseDurS)));
          return targetMin + (steady - targetMin) * easeFn(u);
        }
        if (spec.mode === "monotonic") {
          if (tS <= spec.startS) return spec.from;
          if (tS >= spec.startS + spec.durS) return spec.to;
          const easeFn = gsap.parseEase(spec.ease || "none") || ((p) => p);
          const u = (tS - spec.startS) / Math.max(1e-6, spec.durS);
          return spec.from + (spec.to - spec.from) * easeFn(u);
        }
        return interpSamples(spec.samples, tS);
      }

      const tl = gsap.timeline({ paused: true });
      const livePoses = {};
      const camEl = document.getElementById("camera-layer");
      const targetEls = {};
      for (const t of scene.targets) {
        targetEls[t.id] = document.getElementById(t.domId);
        livePoses[t.id] = Object.assign({}, t.initialPose);
      }

      const master = { t: 0 };
      function applySceneAt(tS) {
        if (scene.camera.active && scene.camera.samples.length >= 2) {
          const c = interpCamera(scene.camera.samples, tS);
          gsap.set(camEl, { transformOrigin: "0px 0px", x: c.x, y: c.y, scale: c.scale, rotation: c.angleDeg });
        } else {
          gsap.set(camEl, { transformOrigin: "0px 0px", x: 0, y: 0, scale: 1, rotation: 0 });
        }
        for (const t of scene.targets) {
          const el = targetEls[t.id];
          if (!el) continue;
          const x = evalCurveAt(t.curves.x, tS, ampScale);
          const y = evalCurveAt(t.curves.y, tS, ampScale);
          const scale = evalCurveAt(t.curves.scale, tS, ampScale);
          const angleDeg = evalCurveAt(t.curves.angleDeg, tS, ampScale);
          let hidden = false;
          if (Array.isArray(t.hiddenIntervals)) {
            for (const [hs, he] of t.hiddenIntervals) {
              if (tS >= hs - 0.002 && tS <= he + 0.002) {
                hidden = true;
                break;
              }
            }
          }
          livePoses[t.id] = { x, y, scale, angleDeg, hidden };
          gsap.set(el, {
            transformOrigin: "50% 50%",
            x: x - t.width * 0.5,
            y: y - t.height * 0.5,
            scale,
            rotation: angleDeg,
            autoAlpha: hidden ? 0 : 1,
          });
        }
      }
      applySceneAt(0);
      tl.fromTo(
        master,
        { t: 0 },
        {
          t: scene.totalDurS,
          duration: scene.totalDurS,
          ease: "none",
          onUpdate: () => applySceneAt(master.t),
        },
        0
      );

      window.__timelines = window.__timelines || {};
      window.__timelines[${JSON.stringify(compId)}] = tl;
      window.__reanimateInspectPose = (id) => (livePoses[id] ? Object.assign({}, livePoses[id]) : null);
    </script>
  </body>
</html>
`;
}

export function writeMotionSceneHyperframesProject(
  outDir: string,
  sceneDoc: any,
  opts: MotionSceneExportOptions = {}
) {
  ensureDir(outDir);
  const manifest = buildMotionSceneManifest(sceneDoc, opts);
  writeFileSync(join(outDir, "index.html"), renderMotionSceneHtml(manifest), "utf8");
  writeJson(join(outDir, "motion-manifest.json"), manifest);
  writeFileSync(
    join(outDir, "README.md"),
    [
      `# HyperFrames Motion Scene Rebuild (${manifest.compositionId})`,
      ``,
      `- Resolution: ${manifest.inputResolution.width}x${manifest.inputResolution.height} @ ${manifest.timebase.fps} fps (${manifest.timebase.totalDurationMs} ms)`,
      `- Camera: observable=${manifest.camera.observable}, active=${manifest.camera.active}, texturedBackground=${manifest.camera.texturedBackground}`,
      `- Targets (${manifest.targets.length}): ${manifest.targets.map((t: any) => `${t.id} (${t.layer}, scale=${t.curves.scale.mode})`).join(", ")}`,
      `- Asset Mode: \`${manifest.provenance.assetMode}\` (editable SVG proxy + CSS/runtime variables for colors & amplitudeScale)`,
      ``,
    ].join("\n"),
    "utf8"
  );
  return manifest;
}
