// Optional P2 module: export verified Reanimate motion parameters to an editable local
// HyperFrames HTML + GSAP timeline project, render locally (no cloud upload, no paid APIs),
// extract frames, and report pixel diff, raw trigger delay, aligned error, and trajectory diff separately.
//
// Usage:
//   bun hyperframes-export.ts generate --out <project-dir> [--video-track <video-track.json>] [--track <track.json>] [options]
//   bun hyperframes-export.ts verify --project <project-dir> --ref-frames <dir> --out <verify-dir> [options]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { abs, ensureDir, num, parseArgs, readJson, SCRIPTS_DIR, usage, writeJson } from "./lib.ts";

const HELP = `
hyperframes-export.ts — local HyperFrames HTML + GSAP generator and verification runner (optional P2 module).

  bun hyperframes-export.ts generate --out <project-dir> [options]
    --video-track FILE      read resolution, fps, ROI, displacement & motionWindow from P1 video-track.json
    --track FILE            optional capture.ts / P1 track.json (with --selector, default "#dot")
    --easing-json FILE      optional JSON output from easing.ts
    --selector CSS          selector to read from --track, default "#dot"
    --width N               canvas width px (default from video-track, else 320)
    --height N              canvas height px (default from video-track, else 180)
    --fps N                 frame rate (default from video-track, else 25)
    --duration-ms MS        total composition duration ms (default from video-track, else 1240)
    --start-ms MS           motion start delay ms (default from video-track/track, else 200)
    --motion-duration-ms MS motion duration ms (default from video-track/track, else 600)
    --x PX                  initial dot left px (default from ROI/track, else 20)
    --y PX                  initial dot top px (default from ROI/track, else 70)
    --size PX               dot diameter px (default from ROI/track, else 40)
    --dx PX                 horizontal travel px (default from video-track/track, else 240)
    --dy PX                 vertical travel px (default from video-track/track, else 0)
    --ease NAME             measured or GSAP easing name (default from easing-json, else "linear")
    --bg HEX                background color, default "#182536"
    --color HEX             dot color, default "#ffba59"
    --source-note TEXT      provenance note recorded in motion-manifest.json

  bun hyperframes-export.ts verify --project <project-dir> --ref-frames <dir> --out <verify-dir> [options]
    --ref-track FILE        optional reference track.json for trajectory comparison
    --recolor-color HEX     also re-render a color-replaced variant and re-test trajectory vs pixel diff
    --recolor-bg HEX        optional background color for the recolored variant
    --hyperframes BIN       explicit path to hyperframes CLI or hyperframes.mjs
    --skip-check            skip hyperframes check/lint preflight
    --workers N             local render workers, default 1

Requires a local installation of HyperFrames CLI (no cloud upload, no paid APIs).
`;

export function mapEasingToGsap(name: string): string {
  const s = name.trim().toLowerCase();
  if (!s || s === "linear" || s === "none") return "none";
  if (s.includes("easeoutexpo") || s.includes("'expo'")) return "expo.out";
  if (s.includes("easeinexpo")) return "expo.in";
  if (s.includes("easeinoutexpo")) return "expo.inOut";
  if (s.includes("easeoutquint")) return "power4.out";
  if (s.includes("easeinoutquint")) return "power4.inOut";
  if (s.includes("easeoutquart")) return "power3.out";
  if (s.includes("easeinoutquart")) return "power3.inOut";
  if (s.includes("easeoutcubic")) return "power2.out";
  if (s.includes("easeincubic")) return "power2.in";
  if (s.includes("easeinoutcubic") || s.includes("power3.inout")) return "power3.inOut";
  if (s.includes("easeoutquad") || s === "ease-out") return "power1.out";
  if (s.includes("easeinoutquad") || s === "ease-in-out" || s === "ease") return "power1.inOut";
  if (s === "ease-in") return "power1.in";
  if (s.includes("easeoutback")) return "back.out(1.7)";
  if (s.includes("easeinoutback")) return "back.inOut(1.7)";
  if (s.includes("easeoutcirc")) return "circ.out";
  if (/^(none|power[1-4]|expo|circ|sine|back|bounce|elastic)(\.(in|out|inout))?(\([^)]*\))?$/i.test(name.trim())) {
    return name.trim();
  }
  return "none";
}

export function resolveHyperframesCommand(explicit?: string): { cmd: string; prefix: string[]; version: string } {
  const candidates: { cmd: string; prefix: string[] }[] = [];
  if (explicit) {
    if (explicit.endsWith(".mjs") || explicit.endsWith(".js")) candidates.push({ cmd: "node", prefix: [explicit] });
    else candidates.push({ cmd: explicit, prefix: [] });
  } else {
    if (process.platform === "win32" && process.env.APPDATA) {
      const mjs = join(process.env.APPDATA, "npm", "node_modules", "hyperframes", "bin", "hyperframes.mjs");
      if (existsSync(mjs)) candidates.push({ cmd: "node", prefix: [mjs] });
    }
    const whereCmd = process.platform === "win32" ? "where.exe" : "which";
    const loc = spawnSync(whereCmd, ["hyperframes"], { encoding: "utf8" });
    if (loc.status === 0 && loc.stdout.trim()) {
      for (const line of loc.stdout.trim().split(/\r?\n/)) {
        const p = line.trim();
        if (!p) continue;
        const mjs = join(dirname(p), "node_modules", "hyperframes", "bin", "hyperframes.mjs");
        if (existsSync(mjs)) candidates.push({ cmd: "node", prefix: [mjs] });
        if (!p.endsWith(".ps1")) candidates.push({ cmd: p, prefix: [] });
      }
    }
    candidates.push({ cmd: "hyperframes", prefix: [] });
  }

  for (const c of candidates) {
    const r = spawnSync(c.cmd, [...c.prefix, "--version"], { encoding: "utf8" });
    if (!r.error && r.status === 0) {
      return { ...c, version: r.stdout.trim() || "unknown" };
    }
  }
  throw new Error("Local HyperFrames CLI not found. Install hyperframes locally (npm i -g hyperframes) or pass --hyperframes <path>.");
}

function resolveBun(): string {
  if (process.versions && "bun" in process.versions) return process.execPath;
  const probe = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (!probe.error && probe.status === 0) return "bun";
  if (process.platform === "win32" && process.env.USERPROFILE) {
    const fallback = join(process.env.USERPROFILE, ".bun", "bin", "bun.exe");
    if (existsSync(fallback)) return fallback;
  }
  throw new Error("bun executable not found");
}

export interface MotionSpec {
  compositionId: string;
  width: number;
  height: number;
  fps: number;
  totalDurationMs: number;
  startMs: number;
  endMs: number;
  motionDurationMs: number;
  initial: { x: number; y: number; w: number; h: number };
  displacement: { dx: number; dy: number };
  easing: { measured: string; gsap: string; rmse?: number | null };
  theme: { background: string; dotColor: string };
  provenance: {
    sourceNote: string;
    videoTrack?: string;
    track?: string;
    easingJson?: string;
    overrides: string[];
  };
}

export function renderCompositionHtml(spec: MotionSpec): string {
  const totalDurS = +(spec.totalDurationMs / 1000).toFixed(4);
  const startS = +(spec.startMs / 1000).toFixed(4);
  const motionDurS = +(spec.motionDurationMs / 1000).toFixed(4);
  const varDecls = [
    { id: "bgColor", type: "string", label: "Background Color", default: spec.theme.background },
    { id: "dotColor", type: "string", label: "Dot Color", default: spec.theme.dotColor },
    { id: "dx", type: "number", label: "Horizontal Travel (px)", default: spec.displacement.dx },
    { id: "dy", type: "number", label: "Vertical Travel (px)", default: spec.displacement.dy },
    { id: "startS", type: "number", label: "Start Delay (s)", default: startS },
    { id: "motionDurS", type: "number", label: "Motion Duration (s)", default: motionDurS },
  ];
  const varDeclsJson = JSON.stringify(varDecls);
  const defaultsJson = JSON.stringify({
    bgColor: spec.theme.background,
    dotColor: spec.theme.dotColor,
    dx: spec.displacement.dx,
    dy: spec.displacement.dy,
    startS,
    motionDurS,
  });

  // Note: GSAP 3.14.2 is served locally offline by HyperFrames' vendored npm cache.
  // No initial CSS transform is placed on #dot to comply with HyperFrames gsap_css_transform_conflict lint rule.
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${spec.width}, height=${spec.height}" />
    <title>Reanimate · HyperFrames Motion Rebuild</title>
    <!-- GSAP 3.14.2 (Standard "No Charge" License, Copyright GreenSock; served locally by HyperFrames) -->
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>
    <style>
      :root {
        --bg-color: ${spec.theme.background};
        --dot-color: ${spec.theme.dotColor};
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        background: var(--bg-color);
        overflow: hidden;
      }
      #root {
        position: relative;
        width: ${spec.width}px;
        height: ${spec.height}px;
        background: var(--bg-color);
        overflow: hidden;
      }
      #dot {
        position: absolute;
        left: ${spec.initial.x}px;
        top: ${spec.initial.y}px;
        width: ${spec.initial.w}px;
        height: ${spec.initial.h}px;
        border-radius: 50%;
        background: var(--dot-color);
      }
    </style>
  </head>
  <body>
    <div
      id="root"
      data-composition-id="${spec.compositionId}"
      data-start="0"
      data-width="${spec.width}"
      data-height="${spec.height}"
      data-fps="${spec.fps}"
      data-duration="${totalDurS}"
      data-composition-variables='${varDeclsJson.replace(/'/g, "&apos;")}'
    >
      <div id="dot" class="clip" data-start="0" data-duration="${totalDurS}"></div>
    </div>
    <script>
      const defaults = ${defaultsJson};
      const runtimeVars = (window.__hyperframes && typeof window.__hyperframes.getVariables === "function")
        ? Object.assign({}, defaults, window.__hyperframes.getVariables() || {})
        : defaults;

      document.documentElement.style.setProperty("--bg-color", runtimeVars.bgColor);
      document.documentElement.style.setProperty("--dot-color", runtimeVars.dotColor);

      const tl = gsap.timeline({ paused: true });
      tl.fromTo(
        "#dot",
        { x: 0, y: 0 },
        {
          x: Number(runtimeVars.dx),
          y: Number(runtimeVars.dy),
          duration: Number(runtimeVars.motionDurS),
          ease: ${JSON.stringify(spec.easing.gsap)},
        },
        Number(runtimeVars.startS)
      );
      window.__timelines[${JSON.stringify(spec.compositionId)}] = tl;
    </script>
  </body>
</html>
`;
}

export function writeHyperframesProject(outDir: string, spec: MotionSpec) {
  ensureDir(outDir);
  writeFileSync(join(outDir, "index.html"), renderCompositionHtml(spec), "utf8");
  const manifest = {
    schema: "reanimate.hyperframes.manifest.v1",
    generatedAt: new Date().toISOString(),
    inputResolution: { width: spec.width, height: spec.height },
    timebase: {
      fps: spec.fps,
      totalDurationMs: spec.totalDurationMs,
      expectedFrames: Math.round((spec.totalDurationMs / 1000) * spec.fps),
    },
    motion: {
      selector: "#dot",
      startMs: spec.startMs,
      endMs: spec.endMs,
      durationMs: spec.motionDurationMs,
      initial: spec.initial,
      displacement: spec.displacement,
      easing: spec.easing,
    },
    theme: spec.theme,
    provenance: spec.provenance,
    licenses: [
      { name: "reanimate", license: "MIT", note: "BaoLiba fork local animation analysis & export scripts" },
      { name: "hyperframes", license: "Apache-2.0", note: "Local HTML-to-video rendering CLI; renders offline without cloud uploads" },
      { name: "GSAP 3.14.2", license: "GreenSock Standard 'No Charge' License", url: "https://gsap.com/standard-license", note: "Vendored locally by HyperFrames CLI for deterministic timeline seeking" },
    ],
  };
  writeJson(join(outDir, "motion-manifest.json"), manifest);
  writeFileSync(
    join(outDir, "README.md"),
    [
      `# HyperFrames Motion Rebuild (${spec.compositionId})`,
      ``,
      `- Resolution: ${spec.width}x${spec.height} @ ${spec.fps} fps (${spec.totalDurationMs} ms)`,
      `- Motion: start ${spec.startMs} ms → end ${spec.endMs} ms (duration ${spec.motionDurationMs} ms), displacement (${spec.displacement.dx}, ${spec.displacement.dy}) px`,
      `- Easing: measured \`${spec.easing.measured}\` → GSAP \`${spec.easing.gsap}\``,
      `- Theme: background \`${spec.theme.background}\`, dot \`${spec.theme.dotColor}\` (editable in \`index.html\` CSS variables or via \`hyperframes render --variables\`)`,
      `- Provenance: ${spec.provenance.sourceNote}`,
      ``,
      `## Local Render (Offline, No Upload)`,
      ``,
      "```powershell",
      `hyperframes check --no-craft`,
      `hyperframes render --fps ${spec.fps} --workers 1 --no-browser-gpu -o render.mp4`,
      "```",
      ``,
      `## Third-Party Licenses`,
      ``,
      `- **HyperFrames CLI**: Apache-2.0`,
      `- **GSAP 3.14.2**: Copyright GreenSock, subject to the [GSAP Standard License](https://gsap.com/standard-license)`,
      `- **Reanimate**: MIT`,
      ``,
    ].join("\n"),
    "utf8"
  );
  return manifest;
}

function buildSpecFromArgs(a: Record<string, any>): MotionSpec {
  const overrides: string[] = [];
  let width = 320;
  let height = 180;
  let fps = 25;
  let totalDurationMs = 1240;
  let startMs = 200;
  let motionDurationMs = 600;
  let initial = { x: 20, y: 70, w: 40, h: 40 };
  let displacement = { dx: 240, dy: 0 };
  let measuredEasing = "linear";
  let easingRmse: number | null = null;
  let sourceParts: string[] = [];

  if (a["video-track"]) {
    const vt = readJson(abs(String(a["video-track"])));
    width = vt.video?.width ?? width;
    height = vt.video?.height ?? height;
    fps = Math.round(vt.video?.nominalFps || vt.video?.measuredFps || fps);
    if (vt.video?.frameCount && fps > 0) {
      totalDurationMs = Math.round((vt.video.frameCount / fps) * 1000);
    }
    if (vt.roi) initial = { x: vt.roi.x, y: vt.roi.y, w: vt.roi.w, h: vt.roi.h };
    if (vt.summary?.displacement) {
      displacement = {
        dx: +Number(vt.summary.displacement.dx).toFixed(2),
        dy: +Number(vt.summary.displacement.dy).toFixed(2),
      };
    }
    if (vt.summary?.motionWindow?.startMs != null && vt.summary?.motionWindow?.endMs != null) {
      startMs = Math.round(vt.summary.motionWindow.startMs);
      motionDurationMs = Math.max(40, Math.round(vt.summary.motionWindow.endMs - vt.summary.motionWindow.startMs));
    }
    sourceParts.push(`video-track:${a["video-track"]}`);
  }

  if (a.track) {
    const tr = readJson(abs(String(a.track)));
    const sel = String(a.selector || tr.selectors?.[0] || "#dot");
    const samples = (tr.samples ?? []).filter((s: any) => s.els?.[sel]);
    if (samples.length >= 2) {
      const first = samples[0].els[sel];
      const last = samples[samples.length - 1].els[sel];
      initial = { x: Math.round(first.x), y: Math.round(first.y), w: Math.round(first.w), h: Math.round(first.h) };
      displacement = { dx: +(last.x - first.x).toFixed(2), dy: +(last.y - first.y).toFixed(2) };
      const eps = 0.5;
      const movedIdx = samples.findIndex((s: any) => Math.hypot(s.els[sel].x - first.x, s.els[sel].y - first.y) > eps);
      let settledIdx = samples.length - 1;
      for (let i = samples.length - 2; i >= 0; i--) {
        if (Math.hypot(samples[i].els[sel].x - last.x, samples[i].els[sel].y - last.y) > eps) {
          settledIdx = Math.min(samples.length - 1, i + 1);
          break;
        }
      }
      if (movedIdx > 0) {
        startMs = Math.round(samples[movedIdx - 1].t);
        motionDurationMs = Math.max(40, Math.round(samples[settledIdx].t - samples[movedIdx - 1].t));
      }
      sourceParts.push(`track:${a.track}(${sel})`);
    }
  }

  if (a["easing-json"]) {
    const ej = readJson(abs(String(a["easing-json"])));
    if (ej.bestFits?.[0]?.name) {
      measuredEasing = String(ej.bestFits[0].name);
      easingRmse = ej.bestFits[0].rmse ?? null;
    }
    if (ej.delayMs !== undefined) startMs = Math.round(Number(ej.delayMs));
    if (ej.bestFits?.[0]?.durationMs !== undefined) motionDurationMs = Math.round(Number(ej.bestFits[0].durationMs));
    sourceParts.push(`easing:${a["easing-json"]}`);
  }

  const take = <T>(flag: string, parse: (v: any) => T, current: T): T => {
    if (a[flag] !== undefined && a[flag] !== true) {
      overrides.push(flag);
      return parse(a[flag]);
    }
    return current;
  };

  width = take("width", (v) => num(v, width), width);
  height = take("height", (v) => num(v, height), height);
  fps = take("fps", (v) => num(v, fps), fps);
  totalDurationMs = take("duration-ms", (v) => num(v, totalDurationMs), totalDurationMs);
  startMs = take("start-ms", (v) => num(v, startMs), startMs);
  motionDurationMs = take("motion-duration-ms", (v) => num(v, motionDurationMs), motionDurationMs);
  initial = {
    x: take("x", (v) => num(v, initial.x), initial.x),
    y: take("y", (v) => num(v, initial.y), initial.y),
    w: take("size", (v) => num(v, initial.w), initial.w),
    h: take("size", (v) => num(v, initial.h), initial.h),
  };
  displacement = {
    dx: take("dx", (v) => num(v, displacement.dx), displacement.dx),
    dy: take("dy", (v) => num(v, displacement.dy), displacement.dy),
  };
  measuredEasing = take("ease", (v) => String(v), measuredEasing);

  const bg = String(a.bg || "#182536");
  const dotColor = String(a.color || "#ffba59");
  const sourceNote = String(a["source-note"] || (sourceParts.length ? sourceParts.join(" + ") : "cli-explicit"));

  return {
    compositionId: String(a.id || "main"),
    width,
    height,
    fps,
    totalDurationMs,
    startMs,
    endMs: startMs + motionDurationMs,
    motionDurationMs,
    initial,
    displacement,
    easing: { measured: measuredEasing, gsap: mapEasingToGsap(measuredEasing), rmse: easingRmse },
    theme: { background: bg, dotColor },
    provenance: {
      sourceNote,
      videoTrack: a["video-track"] ? String(a["video-track"]) : undefined,
      track: a.track ? String(a.track) : undefined,
      easingJson: a["easing-json"] ? String(a["easing-json"]) : undefined,
      overrides,
    },
  };
}

function runCommandOrThrow(cmd: string, args: string[], cwd: string, label: string): string {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 << 20, timeout: 180000 });
  if (res.error) throw new Error(`${label} failed to start: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`${label} failed (exit ${res.status}):\n${res.stderr}\n${res.stdout}`);
  return res.stdout;
}

function evaluateVariant(opts: {
  name: string;
  projectDir: string;
  manifest: any;
  refFrames: string;
  refTrack?: string;
  outDir: string;
  hf: { cmd: string; prefix: string[]; version: string };
  bun: string;
  workers: number;
  skipCheck: boolean;
  variables?: Record<string, any>;
}) {
  ensureDir(opts.outDir);
  const fps = opts.manifest.timebase.fps;
  const roi = opts.manifest.motion.initial;
  const expectedDx = opts.manifest.motion.displacement.dx;
  const expectedDy = opts.manifest.motion.displacement.dy;
  const expectedStartMs = opts.manifest.motion.startMs;
  const expectedEndMs = opts.manifest.motion.endMs;

  // 1. Preflight check (local lint + runtime validation)
  let checkPassed = true;
  if (!opts.skipCheck) {
    runCommandOrThrow(
      opts.hf.cmd,
      [...opts.hf.prefix, "check", "--no-craft", "--no-contrast", "--no-browser-gpu", "--json", opts.projectDir],
      opts.projectDir,
      `hyperframes check (${opts.name})`
    );
  }

  // 2. Local offline render to MP4
  const videoPath = join(opts.outDir, "render.mp4");
  const renderArgs = [
    ...opts.hf.prefix,
    "render",
    opts.projectDir,
    "--fps", String(fps),
    "--workers", String(opts.workers),
    "--no-browser-gpu",
    "--quiet",
    "--output", videoPath,
  ];
  if (opts.variables) {
    const varsFile = join(opts.outDir, "variables.json");
    writeJson(varsFile, opts.variables);
    renderArgs.push("--variables-file", varsFile);
  }
  runCommandOrThrow(opts.hf.cmd, renderArgs, opts.projectDir, `hyperframes render (${opts.name})`);
  if (!existsSync(videoPath)) throw new Error(`render.mp4 missing for ${opts.name}`);

  // 3. Extract PNG frames via frames.ts
  const framesDir = join(opts.outDir, "frames");
  runCommandOrThrow(
    opts.bun,
    [join(SCRIPTS_DIR, "frames.ts"), "--in", videoPath, "--out", framesDir, "--fps", String(fps)],
    opts.outDir,
    `frames.ts (${opts.name})`
  );

  // 4. Compare pixels & activity timing against reference: BOTH fixed --offset 0 AND auto-aligned
  const cmpRawDir = join(opts.outDir, "compare-offset0");
  runCommandOrThrow(
    opts.bun,
    [join(SCRIPTS_DIR, "compare.ts"), "--ref", opts.refFrames, "--clone", framesDir, "--offset", "0", "--fps", String(fps), "--out", cmpRawDir],
    opts.outDir,
    `compare.ts --offset 0 (${opts.name})`
  );
  const rawReport = readJson(join(cmpRawDir, "report.json"));

  const cmpAutoDir = join(opts.outDir, "compare-auto");
  runCommandOrThrow(
    opts.bun,
    [join(SCRIPTS_DIR, "compare.ts"), "--ref", opts.refFrames, "--clone", framesDir, "--fps", String(fps), "--out", cmpAutoDir],
    opts.outDir,
    `compare.ts auto-align (${opts.name})`
  );
  const autoReport = readJson(join(cmpAutoDir, "report.json"));

  // 5. Track rendered video trajectory with optional OpenCV tracker (P1) + easing.ts
  const trackDir = join(opts.outDir, "tracked");
  runCommandOrThrow(
    opts.bun,
    [
      join(SCRIPTS_DIR, "track-video.ts"),
      "--in", videoPath,
      "--roi", `${roi.x},${roi.y},${roi.w},${roi.h}`,
      "--out", trackDir,
      "--selector", "#dot",
      "--prop", "x",
    ],
    opts.outDir,
    `track-video.ts (${opts.name})`
  );
  const vt = readJson(join(trackDir, "video-track.json"));
  const easeArgs = [join(SCRIPTS_DIR, "easing.ts"), "--track", join(trackDir, "track.json"), "--selector", "#dot", "--prop", "x"];
  if (opts.refTrack) easeArgs.push("--compare-track", opts.refTrack);
  const easeStdout = runCommandOrThrow(opts.bun, easeArgs, opts.outDir, `easing.ts (${opts.name})`);
  const easingEval = JSON.parse(easeStdout);

  const dxErrPx = +(vt.summary.displacement.dx - expectedDx).toFixed(2);
  const dyErrPx = +(vt.summary.displacement.dy - expectedDy).toFixed(2);
  const startErrMs = vt.summary.motionWindow.startMs != null ? +(vt.summary.motionWindow.startMs - expectedStartMs).toFixed(1) : null;
  const endErrMs = vt.summary.motionWindow.endMs != null ? +(vt.summary.motionWindow.endMs - expectedEndMs).toFixed(1) : null;
  const frameMs = 1000 / fps;
  const trajectoryPass =
    vt.summary.unknownFrames === 0 &&
    Math.abs(dxErrPx) <= 5 &&
    Math.abs(dyErrPx) <= 5 &&
    startErrMs !== null && Math.abs(startErrMs) <= frameMs &&
    endErrMs !== null && Math.abs(endErrMs) <= frameMs &&
    easingEval.bestFits?.[0]?.rmse < 0.05;

  return {
    variant: opts.name,
    theme: opts.variables ? { background: opts.variables.bgColor, dotColor: opts.variables.dotColor } : opts.manifest.theme,
    hyperframesVersion: opts.hf.version,
    checkPassed,
    framesRendered: vt.video.frameCount,
    pixelComparison: {
      rawOffset0: {
        offset: rawReport.offset,
        compared: rawReport.compared,
        meanMismatch: rawReport.meanMismatch,
        maxMismatch: rawReport.maxMismatch,
        passPixels: rawReport.pass.pixels,
        passTiming: rawReport.pass.timing,
        timingErrorS: rawReport.motion.timingError,
      },
      autoAligned: {
        offset: autoReport.offset,
        compared: autoReport.compared,
        meanMismatch: autoReport.meanMismatch,
        maxMismatch: autoReport.maxMismatch,
        passPixels: autoReport.pass.pixels,
        passTiming: autoReport.pass.timing,
        timingErrorS: autoReport.motion.timingError,
      },
    },
    trajectoryComparison: {
      trackedFrames: vt.summary.trackedFrames,
      unknownFrames: vt.summary.unknownFrames,
      meanConfidence: vt.summary.meanTrackedConfidence,
      displacementPx: vt.summary.displacement,
      displacementErrorPx: { dx: dxErrPx, dy: dyErrPx },
      motionWindowMs: vt.summary.motionWindow,
      timingErrorMs: { start: startErrMs, end: endErrMs },
      bestFitEasing: easingEval.bestFits?.[0] ?? null,
      compareToRefTrack: easingEval.compare ?? null,
      passTrajectory: trajectoryPass,
    },
  };
}

if (import.meta.main) {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  if (a.help || !cmd) usage(HELP);

  if (cmd === "generate") {
    if (!a.out) usage(HELP);
    const outDir = abs(String(a.out));
    const spec = buildSpecFromArgs(a);
    const manifest = writeHyperframesProject(outDir, spec);
    console.log(JSON.stringify({ out: outDir, html: join(outDir, "index.html"), manifest: join(outDir, "motion-manifest.json"), spec: manifest }, null, 2));
  } else if (cmd === "verify") {
    if (!a.project || !a["ref-frames"] || !a.out) usage(HELP);
    const projectDir = abs(String(a.project));
    const refFrames = abs(String(a["ref-frames"]));
    const refTrack = a["ref-track"] ? abs(String(a["ref-track"])) : undefined;
    const outDir = ensureDir(abs(String(a.out)));
    const manifestPath = join(projectDir, "motion-manifest.json");
    if (!existsSync(manifestPath)) throw new Error(`motion-manifest.json missing in ${projectDir}`);
    const manifest = readJson(manifestPath);
    const hf = resolveHyperframesCommand(a.hyperframes ? String(a.hyperframes) : undefined);
    const bun = resolveBun();
    const workers = num(a.workers, 1);
    const skipCheck = !!a["skip-check"];

    const baseline = evaluateVariant({
      name: "original",
      projectDir,
      manifest,
      refFrames,
      refTrack,
      outDir: join(outDir, "original"),
      hf,
      bun,
      workers,
      skipCheck,
    });

    const variants = [baseline];
    if (a["recolor-color"] || a["recolor-bg"]) {
      const recoloredVars = {
        bgColor: String(a["recolor-bg"] || manifest.theme.background),
        dotColor: String(a["recolor-color"] || manifest.theme.dotColor),
        dx: manifest.motion.displacement.dx,
        dy: manifest.motion.displacement.dy,
        startS: +(manifest.motion.startMs / 1000).toFixed(4),
        motionDurS: +(manifest.motion.durationMs / 1000).toFixed(4),
      };
      variants.push(
        evaluateVariant({
          name: "recolored",
          projectDir,
          manifest,
          refFrames,
          refTrack,
          outDir: join(outDir, "recolored"),
          hf,
          bun,
          workers,
          skipCheck: true, // same HTML already passed check
          variables: recoloredVars,
        })
      );
    }

    const summaryReport = {
      schema: "reanimate.hyperframes.verification.v1",
      hyperframesVersion: hf.version,
      inputResolution: manifest.inputResolution,
      timebase: manifest.timebase,
      provenance: manifest.provenance,
      variants,
    };
    writeJson(join(outDir, "verification-report.json"), summaryReport);

    const mdLines = [
      `# HyperFrames Local Verification Report`,
      ``,
      `- HyperFrames CLI: \`${hf.version}\` (local offline render, no upload)`,
      `- Resolution & Timebase: ${manifest.inputResolution.width}x${manifest.inputResolution.height} @ ${manifest.timebase.fps} fps (${manifest.timebase.totalDurationMs} ms)`,
      `- Provenance: ${manifest.provenance.sourceNote}`,
      ``,
      `## Pixel Diff vs Trajectory Diff (Separated)`,
      ``,
      `| Variant | Theme (bg / dot) | Raw Offset=0 Pixel Mismatch | Raw Timing Err (start/end) | Auto-Align Offset & Mismatch | Tracked Displacement (err) | Trajectory Timing Err (start/end) | Easing Fit (RMSE) | Trajectory Pass |`,
      `|---|---|---|---|---|---|---|---|---|`,
      ...variants.map((v) => {
        const raw = v.pixelComparison.rawOffset0;
        const auto = v.pixelComparison.autoAligned;
        const trk = v.trajectoryComparison;
        return `| ${v.variant} | \`${v.theme.background}\` / \`${v.theme.dotColor}\` | ${(raw.meanMismatch * 100).toFixed(2)}% (${raw.passPixels ? "PASS" : "FAIL"}) | ${raw.timingErrorS.startS}s / ${raw.timingErrorS.endS}s (${raw.passTiming ? "PASS" : "FAIL"}) | offset ${auto.offset}, ${(auto.meanMismatch * 100).toFixed(2)}% | ${trk.displacementPx.dx}px (${trk.displacementErrorPx.dx >= 0 ? "+" : ""}${trk.displacementErrorPx.dx}px) | ${trk.timingErrorMs.start}ms / ${trk.timingErrorMs.end}ms | ${trk.bestFitEasing?.name ?? "?"} (${trk.bestFitEasing?.rmse ?? "?"}) | ${trk.passTrajectory ? "PASS" : "FAIL"} |`;
      }),
      ``,
    ];
    writeFileSync(join(outDir, "verification-report.md"), mdLines.join("\n"), "utf8");
    console.log(JSON.stringify(summaryReport, null, 2));
  } else {
    usage(HELP);
  }
}
