// Optional P2 module: export verified Reanimate motion parameters to an editable local
// HyperFrames HTML + GSAP timeline project, render locally (no cloud upload, no paid APIs),
// extract frames, and report pixel diff, raw trigger delay, aligned error, and reference-aligned
// trajectory diff (X, Y, 2D, coverage, easing family) separately.
//
// Usage:
//   bun hyperframes-export.ts generate --out <project-dir> [--video-track <video-track.json>] [--track <track.json>] [options]
//   bun hyperframes-export.ts verify --project <project-dir> --ref-frames <dir> --out <verify-dir> [options]
import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { abs, ensureDir, num, parseArgs, readJson, SCRIPTS_DIR, usage, writeJson } from "./lib.ts";
import {
  DEFAULT_TRAJECTORY_THRESHOLDS,
  evaluateTrajectoryAgainstReference,
  extractTrackPoints,
  fitMotionCurveFromPoints,
  type TrackTimebaseMeta,
  type TrajectoryThresholds,
} from "./trajectory-eval.ts";
import {
  DEFAULT_UI_MOTION_THRESHOLDS,
  evaluateUiMotionAgainstReference,
  type IndependentUiReference,
  type UiMotionThresholds,
} from "./ui-motion-eval.ts";
import { writeMotionSceneHyperframesProject } from "./hyperframes-motion-scene.ts";
import {
  DEFAULT_MOTION_SCENE_THRESHOLDS,
  evaluateMotionSceneAgainstTruth,
} from "./motion-scene-eval.ts";

export type CheckStatus = "passed" | "failed" | "skipped" | "timeout";
export type StageExecutionStatus = "passed" | "failed" | "skipped" | "timeout" | "not_run";
export type StageStatus =
  | "completed"
  | "compared"
  | "rendered"
  | "passed"
  | "failed"
  | "skipped"
  | "timeout"
  | "not_run"
  | "UNVERIFIED_TIMEOUT"
  | "unverified_preflight_failed"
  | "unverified_dependency_failed";

export interface StageRecord {
  status: StageExecutionStatus;
  elapsedMs: number | null;
  timeoutMs: number | null;
  error?: string;
  mode?: "full" | "preview";
  isPreview?: boolean;
}

export interface VariantStageMap {
  check: StageRecord;
  render: StageRecord;
  frames: StageRecord;
  compare: StageRecord;
  track: StageRecord;
  easing: StageRecord;
}

export interface StageTimeouts {
  checkMs: number;
  renderMs: number;
  framesMs: number;
  compareMs: number;
  trackMs: number;
  easingMs: number;
}

export const DEFAULT_STAGE_TIMEOUTS: StageTimeouts = {
  checkMs: 180000,
  renderMs: 300000,
  framesMs: 180000,
  compareMs: 300000,
  trackMs: 180000,
  easingMs: 180000,
};

export function createInitialStages(timeouts: StageTimeouts, compareMode: "full" | "preview" = "full"): VariantStageMap {
  return {
    check: { status: "not_run", elapsedMs: null, timeoutMs: timeouts.checkMs },
    render: { status: "not_run", elapsedMs: null, timeoutMs: timeouts.renderMs },
    frames: { status: "not_run", elapsedMs: null, timeoutMs: timeouts.framesMs },
    compare: {
      status: "not_run",
      elapsedMs: null,
      timeoutMs: timeouts.compareMs,
      mode: compareMode,
      isPreview: compareMode === "preview",
    },
    track: { status: "not_run", elapsedMs: null, timeoutMs: timeouts.trackMs },
    easing: { status: "not_run", elapsedMs: null, timeoutMs: timeouts.easingMs },
  };
}

const ARTIFACT_MANIFEST_NAME = ".reanimate-artifacts.json";
const MANAGED_VARIANT_SUBPATHS = [
  "render.mp4",
  "variables.json",
  "retrack-targets.json",
  "frames",
  "compare-offset0",
  "compare-auto",
  "tracked",
  "retracked",
  "ui-analysis",
];

/**
 * Canonicalize an existing or not-yet-existing path for safe cross-platform overlap comparison:
 * resolves symlinks / junctions on the deepest existing ancestor, normalizes separators,
 * strips trailing slashes (preserving drive/root), and lowercases on Windows.
 */
export function canonicalizePathForCompare(rawPath: string): string {
  const absPath = resolve(rawPath);
  const missingTail: string[] = [];
  let cursor = absPath;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missingTail.unshift(basename(cursor));
    cursor = parent;
  }
  let realBase = cursor;
  if (existsSync(cursor)) {
    try {
      realBase = typeof realpathSync.native === "function" ? realpathSync.native(cursor) : realpathSync(cursor);
    } catch {
      realBase = cursor;
    }
  }
  let full = missingTail.length > 0 ? join(realBase, ...missingTail) : realBase;
  // Normalize trailing separator except for root ("/" or "C:\")
  while (full.length > 1 && (full.endsWith("/") || full.endsWith("\\"))) {
    if (process.platform === "win32" && /^[a-zA-Z]:[\\/]$/.test(full)) break;
    full = full.slice(0, -1);
  }
  return process.platform === "win32" ? full.toLowerCase() : full;
}

export function pathsOverlap(pathA: string, pathB: string): boolean {
  const a = canonicalizePathForCompare(pathA);
  const b = canonicalizePathForCompare(pathB);
  if (a === b) return true;
  const aPrefix = a.endsWith(sep) ? a : a + sep;
  const bPrefix = b.endsWith(sep) ? b : b + sep;
  return b.startsWith(aPrefix) || a.startsWith(bPrefix);
}

/**
 * P4-B06 preflight path safety guard: MUST execute before ANY mkdir, cleanup, or write.
 * Rejects any identical, parent/child, or symlink/junction real-path overlap between
 * verification inputs and managed output/cleanup targets.
 */
export function validateVerifyPaths(opts: {
  outDir: string;
  variantNames: string[];
  inputs: { label: string; path?: string }[];
}): void {
  const managedTargets: { label: string; path: string }[] = [
    { label: "verification-report.json", path: join(opts.outDir, "verification-report.json") },
    { label: "verification-report.md", path: join(opts.outDir, "verification-report.md") },
    ...opts.variantNames.map((v) => ({ label: `variant output dir (${v})`, path: join(opts.outDir, v) })),
  ];
  const outCanon = canonicalizePathForCompare(opts.outDir);

  for (const inp of opts.inputs) {
    if (!inp.path) continue;
    const inpCanon = canonicalizePathForCompare(inp.path);
    // Reject if input path IS the output directory itself or a parent containing the output directory
    if (inpCanon === outCanon || outCanon.startsWith(inpCanon.endsWith(sep) ? inpCanon : inpCanon + sep)) {
      throw new Error(
        `Path conflict (P4-B06): input ${inp.label} (${inp.path} -> ${inpCanon}) overlaps verification output directory (${opts.outDir} -> ${outCanon}); aborting before any cleanup or write.`
      );
    }
    for (const target of managedTargets) {
      if (pathsOverlap(inp.path, target.path)) {
        const targetCanon = canonicalizePathForCompare(target.path);
        throw new Error(
          `Path conflict (P4-B06): input ${inp.label} (${inp.path} -> ${inpCanon}) overlaps managed output target ${target.label} (${target.path} -> ${targetCanon}); aborting before any cleanup or write.`
        );
      }
    }
  }
}

function isStrictlyInside(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate);
  return Boolean(rel) && !rel.startsWith("..") && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel);
}

export interface VariantWorkspace {
  variantDir: string;
  workDir: string;
  isolatedRun: boolean;
  runId: string;
  registeredFiles: Set<string>;
  registerFile: (absPath: string) => void;
}

/**
 * P4-B06 safe variant workspace preparation:
 * - Cleans ONLY files explicitly registered in `.reanimate-artifacts.json` by a prior Reanimate run.
 * - NEVER uses before/after directory diffs to guess ownership (concurrent user/agent files are never adopted).
 * - NEVER recursively deletes unowned/user directories or files.
 * - If any managed subpath still exists with unowned user files (e.g. user files inside `frames/`),
 *   automatically isolates this run into `<variantDir>/.reanimate-runs/<runId>` so user files remain untouched.
 */
function prepareVariantWorkspace(variantDir: string): VariantWorkspace {
  ensureDir(variantDir);
  const manifestPath = join(variantDir, ARTIFACT_MANIFEST_NAME);
  if (existsSync(manifestPath)) {
    try {
      const prev = readJson(manifestPath);
      const validSchema =
        prev &&
        (prev.schema === "reanimate.verify.artifacts.v2" || prev.schema === "reanimate.verify.artifacts.v1") &&
        Array.isArray(prev.files);
      if (validSchema) {
        for (const relFile of prev.files) {
          if (typeof relFile !== "string" || !relFile) continue;
          const target = resolve(variantDir, relFile);
          if (!isStrictlyInside(variantDir, target) || !existsSync(target)) continue;
          const st = lstatSync(target);
          if (!st.isDirectory()) {
            rmSync(target, { force: true });
          }
        }
        const prevDirs: string[] = Array.isArray(prev.dirs) ? [...prev.dirs] : [];
        prevDirs.sort((a, b) => b.length - a.length);
        for (const relDir of prevDirs) {
          if (typeof relDir !== "string" || !relDir) continue;
          const target = resolve(variantDir, relDir);
          if (!isStrictlyInside(variantDir, target) || !existsSync(target)) continue;
          try {
            const st = lstatSync(target);
            if (st.isDirectory() && !st.isSymbolicLink() && readdirSync(target).length === 0) {
              rmdirSync(target);
            }
          } catch {}
        }
        const runsRoot = join(variantDir, ".reanimate-runs");
        if (existsSync(runsRoot)) {
          try {
            if (readdirSync(runsRoot).length === 0) rmdirSync(runsRoot);
          } catch {}
        }
      }
    } catch {
      // Malformed manifest: refuse to guess or blindly delete anything
    }
    try {
      rmSync(manifestPath, { force: true });
    } catch {}
  }

  const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const hasUnownedManagedCollision = MANAGED_VARIANT_SUBPATHS.some((name) => existsSync(join(variantDir, name)));
  const workDir = hasUnownedManagedCollision ? join(variantDir, ".reanimate-runs", runId) : variantDir;
  ensureDir(workDir);

  const registeredFiles = new Set<string>();
  const registerFile = (absPath: string) => {
    const resolved = resolve(absPath);
    if (!isStrictlyInside(variantDir, resolved) || !existsSync(resolved)) return;
    try {
      const st = lstatSync(resolved);
      if (!st.isDirectory()) {
        registeredFiles.add(relative(variantDir, resolved));
      }
    } catch {}
  };

  return {
    variantDir,
    workDir,
    isolatedRun: hasUnownedManagedCollision,
    runId,
    registeredFiles,
    registerFile,
  };
}

function registerFramesOutputs(ws: VariantWorkspace, framesDir: string) {
  const metaPath = join(framesDir, "frames.json");
  let count = 0;
  if (existsSync(metaPath)) {
    ws.registerFile(metaPath);
    try {
      const meta = readJson(metaPath);
      if (typeof meta?.count === "number" && meta.count > 0) count = Math.floor(meta.count);
    } catch {}
  }
  if (count > 0) {
    for (let i = 1; i <= count; i++) {
      ws.registerFile(join(framesDir, `${String(i).padStart(4, "0")}.png`));
    }
  } else {
    // Partial timeout fallback: register only contiguous 1-based %04d.png files actually emitted by ffmpeg
    for (let i = 1; i <= 100000; i++) {
      const p = join(framesDir, `${String(i).padStart(4, "0")}.png`);
      if (!existsSync(p)) break;
      ws.registerFile(p);
    }
  }
}

function registerCompareOutputs(ws: VariantWorkspace, cmpDir: string, diffMode: "none" | "worst" | "all") {
  const repPath = join(cmpDir, "report.json");
  const mdPath = join(cmpDir, "report.md");
  ws.registerFile(repPath);
  ws.registerFile(mdPath);
  if (diffMode !== "none" && existsSync(repPath)) {
    try {
      const rep = readJson(repPath);
      const frames: any[] = Array.isArray(rep?.frames) ? rep.frames : [];
      const diffDir = join(cmpDir, "diff");
      const diffCount = typeof rep?.diffFilesWritten === "number" ? rep.diffFilesWritten : 0;
      if (diffCount > 0 && existsSync(diffDir)) {
        const compared = frames.filter((f) => typeof f?.mismatch === "number");
        const candidates =
          diffMode === "all"
            ? compared
            : [...compared].sort((a, b) => b.mismatch - a.mismatch).slice(0, diffCount);
        for (const f of candidates) {
          if (typeof f?.i === "number") {
            ws.registerFile(join(diffDir, `${String(f.i).padStart(4, "0")}.png`));
          }
        }
      }
    } catch {}
  }
}

function finalizeVariantWorkspace(ws: VariantWorkspace) {
  const createdFiles = [...ws.registeredFiles].sort();
  const createdDirSet = new Set<string>();
  for (const f of createdFiles) {
    let cur = dirname(f);
    while (cur && cur !== "." && cur !== sep) {
      createdDirSet.add(cur);
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  if (ws.isolatedRun) {
    let cur = relative(ws.variantDir, ws.workDir);
    while (cur && cur !== "." && cur !== sep) {
      createdDirSet.add(cur);
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  if (createdFiles.length > 0 || createdDirSet.size > 0) {
    writeJson(join(ws.variantDir, ARTIFACT_MANIFEST_NAME), {
      schema: "reanimate.verify.artifacts.v2",
      ownershipMode: "explicit-registered-outputs",
      runId: ws.runId,
      isolatedRun: ws.isolatedRun,
      workDirRel: relative(ws.variantDir, ws.workDir) || ".",
      files: createdFiles,
      dirs: [...createdDirSet].sort(),
    });
  }
}

function cleanManagedReportFiles(outDir: string) {
  for (const name of ["verification-report.json", "verification-report.md"]) {
    const p = join(outDir, name);
    if (existsSync(p)) {
      rmSync(p, { force: true });
    }
  }
}

export interface CommandRunResult {
  ok: boolean;
  timedOut: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  errorMessage?: string;
  elapsedMs: number;
  timeoutMs: number;
}

export function isSpawnTimeout(res: { error?: any; signal?: string | null; status?: number | null }, elapsedMs: number, timeoutMs: number): boolean {
  const errCode = res.error?.code;
  const errMsg = String(res.error?.message || "");
  if (errCode === "ETIMEDOUT" || /ETIMEDOUT|timed out/i.test(errMsg)) return true;
  if (res.status === null && (res.signal === "SIGTERM" || res.signal === "SIGKILL") && elapsedMs >= timeoutMs * 0.85) {
    return true;
  }
  return false;
}

export function buildTimeoutPixelComparison(opts: {
  timeoutMs: number;
  mode: string;
  diffMode: string;
  detail: string;
  elapsedMs?: number;
}) {
  const isPreview = opts.mode === "preview";
  return {
    status: "UNVERIFIED_TIMEOUT" as const,
    mode: opts.mode,
    isPreview,
    formalAcceptanceEligible: false,
    diffMode: opts.diffMode,
    timeoutMs: opts.timeoutMs,
    elapsedMs: opts.elapsedMs ?? opts.timeoutMs,
    error: opts.detail,
    rawOffset0: null,
    autoAligned: null,
  };
}

export function buildTimeoutTrajectoryComparison(opts: {
  timeoutMs: number;
  detail: string;
  elapsedMs?: number;
}) {
  return {
    verificationMode: "UNVERIFIED_TIMEOUT" as const,
    referenceMatchStatus: "UNVERIFIED_TIMEOUT" as const,
    timeoutMs: opts.timeoutMs,
    elapsedMs: opts.elapsedMs ?? opts.timeoutMs,
    error: opts.detail,
    trackedFrames: 0,
    unknownFrames: 0,
    meanConfidence: null,
    displacementPx: null,
    displacementErrorPx: null,
    motionWindowMs: null,
    timingErrorMs: null,
    bestFitEasing: null,
    jointFit: null,
    compareToRefTrack: null,
    referenceComparison: null,
    passSelfConsistency: null,
    passReferenceMatch: null,
    passTrajectory: null,
    failReasons: [`UNVERIFIED_TIMEOUT: ${opts.detail}`],
  };
}

export function checkStatusToPassed(status: CheckStatus): boolean | null {
  if (status === "passed") return true;
  if (status === "failed") return false;
  return null;
}

export function formatCheckStatusLabel(status: CheckStatus): string {
  if (status === "passed") return "PASSED";
  if (status === "failed") return "FAILED";
  if (status === "timeout") return "TIMEOUT";
  return "SKIPPED";
}

export function buildPreflightFailedVariant(opts: {
  name: string;
  theme: Record<string, any>;
  hyperframesVersion: string;
  checkError: string;
  timeouts?: StageTimeouts;
  compareMode?: "full" | "preview";
  elapsedMs?: number;
}) {
  const stages = createInitialStages(opts.timeouts ?? DEFAULT_STAGE_TIMEOUTS, opts.compareMode ?? "full");
  stages.check = {
    status: "failed",
    elapsedMs: opts.elapsedMs ?? null,
    timeoutMs: (opts.timeouts ?? DEFAULT_STAGE_TIMEOUTS).checkMs,
    error: opts.checkError,
  };
  return {
    variant: opts.name,
    theme: opts.theme,
    hyperframesVersion: opts.hyperframesVersion,
    checkStatus: "failed" as CheckStatus,
    checkPassed: false,
    checkError: opts.checkError,
    renderStatus: "unverified_preflight_failed" as const,
    framesRendered: 0,
    stages,
    pixelComparison: {
      status: "unverified_preflight_failed" as const,
      isPreview: (opts.compareMode ?? "full") === "preview",
      formalAcceptanceEligible: false,
      rawOffset0: null,
      autoAligned: null,
    },
    trajectoryComparison: {
      verificationMode: "unverified_preflight_failed" as const,
      referenceMatchStatus: "unverified_preflight_failed" as const,
      trackedFrames: 0,
      unknownFrames: 0,
      meanConfidence: null,
      displacementPx: null,
      displacementErrorPx: null,
      motionWindowMs: null,
      timingErrorMs: null,
      bestFitEasing: null,
      jointFit: null,
      compareToRefTrack: null,
      referenceComparison: null,
      passSelfConsistency: null,
      passReferenceMatch: null,
      passTrajectory: null,
      failReasons: [
        "preflight check failed; render, pixel comparison, and trajectory verification were not executed",
      ],
    },
  };
}

export function buildPreflightTimeoutVariant(opts: {
  name: string;
  theme: Record<string, any>;
  hyperframesVersion: string;
  checkError: string;
  timeouts: StageTimeouts;
  compareMode: "full" | "preview";
  elapsedMs: number;
  manifestKind?: "motion" | "ui-motion";
}) {
  const stages = createInitialStages(opts.timeouts, opts.compareMode);
  stages.check = {
    status: "timeout",
    elapsedMs: opts.elapsedMs,
    timeoutMs: opts.timeouts.checkMs,
    error: opts.checkError,
  };
  const base: any = {
    variant: opts.name,
    theme: opts.theme,
    hyperframesVersion: opts.hyperframesVersion,
    checkStatus: "timeout" as CheckStatus,
    checkPassed: null,
    checkError: opts.checkError,
    renderStatus: "not_run" as const,
    framesRendered: 0,
    stageTimingsMs: { check: opts.elapsedMs },
    stages,
    pixelComparison: {
      status: "not_run" as const,
      blockedBy: "check_timeout",
      mode: opts.compareMode,
      isPreview: opts.compareMode === "preview",
      formalAcceptanceEligible: false,
      rawOffset0: null,
      autoAligned: null,
    },
  };
  if (opts.manifestKind === "ui-motion") {
    base.uiMotionComparison = {
      verificationMode: "not_run" as const,
      referenceMatchStatus: "not_run" as const,
      blockedBy: "check_timeout",
      passSelfConsistency: null,
      passReferenceMatch: null,
      passUiMotion: null,
      failReasons: [`preflight check timed out (${opts.checkError}); downstream stages were not executed`],
    };
  } else {
    base.trajectoryComparison = {
      verificationMode: "not_run" as const,
      referenceMatchStatus: "not_run" as const,
      blockedBy: "check_timeout",
      trackedFrames: 0,
      unknownFrames: 0,
      meanConfidence: null,
      displacementPx: null,
      displacementErrorPx: null,
      motionWindowMs: null,
      timingErrorMs: null,
      bestFitEasing: null,
      jointFit: null,
      compareToRefTrack: null,
      referenceComparison: null,
      passSelfConsistency: null,
      passReferenceMatch: null,
      passTrajectory: null,
      failReasons: [`preflight check timed out (${opts.checkError}); downstream stages were not executed`],
    };
  }
  return base;
}

export function renderVerificationMarkdown(summaryReport: any): string {
  const manifest = summaryReport;
  const variants: any[] = summaryReport.variants ?? [];
  const failedChecks = variants.filter((v) => v.checkStatus === "failed");
  const timedOutChecks = variants.filter((v) => v.checkStatus === "timeout");
  const isPreviewMode = summaryReport.compareMode === "preview";
  const isUiMotion = summaryReport.manifestSchema === "reanimate.hyperframes.ui-motion.manifest.v1" || variants.some((v) => v.uiMotionComparison);
  const isMotionScene = summaryReport.manifestSchema === "reanimate.hyperframes.motion-scene.manifest.v1" || variants.some((v) => v.motionSceneComparison);

  const lines = [
    `# HyperFrames Local Verification Report`,
    ``,
    `- Overall Status: \`${summaryReport.overallStatus ?? "completed"}\``,
    `- Manifest Schema: \`${summaryReport.manifestSchema ?? "reanimate.hyperframes.manifest.v1"}\``,
    `- HyperFrames CLI: \`${summaryReport.hyperframesVersion}\` (local offline render, no upload)`,
    `- Resolution & Timebase: ${manifest.inputResolution.width}x${manifest.inputResolution.height} @ ${manifest.timebase.fps} fps (${manifest.timebase.totalDurationMs} ms)`,
    `- Compare Mode: \`${summaryReport.compareMode ?? "full"}\`${isPreviewMode ? " **[PREVIEW ONLY — NOT FOR FORMAL FULL-RESOLUTION ACCEPTANCE]**" : ""}`,
    `- Provenance (${manifest.provenance.mode ?? "manual-override"}): ${manifest.provenance.sourceNote}`,
    ``,
  ];

  // Unified Stage Execution Status Matrix (guaranteed 1:1 with JSON `v.stages`)
  if (variants.some((v) => v.stages)) {
    lines.push(
      `## Stage Execution Matrix`,
      ``,
      `| Variant | check | render | frames | compare | track | easing |`,
      `|---|---|---|---|---|---|---|`,
      ...variants.map((v) => {
        const st = v.stages || {};
        const fmt = (k: string) => {
          const rec = st[k];
          if (!rec) return "not_run";
          const suffix = k === "compare" && rec.isPreview ? " (PREVIEW)" : "";
          return `\`${rec.status}\`${suffix}`;
        };
        return `| ${v.variant} | ${fmt("check")} | ${fmt("render")} | ${fmt("frames")} | ${fmt("compare")} | ${fmt("track")} | ${fmt("easing")} |`;
      }),
      ``
    );
  }

  if (isMotionScene) {
    lines.push(
      `## Motion Scene Verification Summary (Raw Observed / Fitted / Rendered Re-Track)`,
      ``,
      `| Variant | Preflight Check | Pixel Compare | Mode / Asset | Camera 5-Probe Err | Targets Summary (center / scale / angle / visCov) | Rendered Re-Track Verdict |`,
      `|---|---|---|---|---|---|---|`,
      ...variants.map((v) => {
        const checkCol = formatCheckStatusLabel(v.checkStatus);
        if (v.checkStatus === "failed") {
          return `| ${v.variant} | ${checkCol} | UNVERIFIED (preflight failed) | not_run | UNVERIFIED | UNVERIFIED | UNVERIFIED (preflight check failed) |`;
        }
        if (v.checkStatus === "timeout") {
          return `| ${v.variant} | ${checkCol} | NOT_RUN (check timeout) | not_run | NOT_RUN | NOT_RUN | UNVERIFIED_TIMEOUT (preflight check timed out) |`;
        }
        if (v.renderStatus === "UNVERIFIED_TIMEOUT") {
          return `| ${v.variant} | ${checkCol} | NOT_RUN (render timeout) | not_run | NOT_RUN | NOT_RUN | UNVERIFIED_TIMEOUT (render stage timed out) |`;
        }
        const pix = v.pixelComparison;
        const pixCol = !pix || pix.status === "skipped" || pix.status === "not_run"
          ? `${(pix?.status ?? "skipped").toUpperCase()}`
          : pix.status === "UNVERIFIED_TIMEOUT"
            ? `UNVERIFIED_TIMEOUT (${pix.timeoutMs ?? "?"}ms)`
            : pix.rawOffset0
              ? `${(pix.rawOffset0.meanMismatch * 100).toFixed(2)}%${pix.isPreview ? " [PREVIEW]" : ""}`
              : `UNVERIFIED (${pix.status})`;
        const ms = v.motionSceneComparison;
        if (!ms || ms.referenceMatchStatus === "UNVERIFIED_TIMEOUT") {
          return `| ${v.variant} | ${checkCol} | ${pixCol} | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT (re-track timed out) |`;
        }
        if (ms.verificationMode === "self-consistency-only") {
          return `| ${v.variant} | ${checkCol} | ${pixCol} | SELF-ONLY (${ms.assetMode || "proxy"}) | ${ms.renderedCameraStatus ?? "N/A"} | tracked=${ms.renderedSummaryTargets ?? "N/A"} | SELF-ONLY (no --ref-motion; ref unverified) |`;
        }
        const rt = ms.renderedRetrack;
        const camCol = rt?.camera?.truthCameraAllNull
          ? `blank (nonNull=${rt.camera.nonNullOnBlankFrames})`
          : rt?.camera?.probeMeanErrorPx != null
            ? `${rt.camera.probeMeanErrorPx}px (valid ${(rt.camera.validRatio * 100).toFixed(1)}%)`
            : "N/A";
        const tCols = Object.values<any>(rt?.targets || {})
          .map((td) => `${td.id}: ${td.errors?.centerMeanPx ?? "?"}px / ${td.errors?.scaleRelMean != null ? (td.errors.scaleRelMean * 100).toFixed(2) + "%" : "?"} / ${td.errors?.angleMeanAbsDeg ?? "null"}deg / ${(td.coverage?.visible * 100).toFixed(1)}%`)
          .join("; ");
        const verdict = rt?.pass ? "PASS" : `FAIL (${(rt?.failReasons || []).join("; ")})`;
        return `| ${v.variant} | ${checkCol} | ${pixCol} | ${ms.verificationMode} (${ms.assetMode || "proxy"}) | ${camCol} | ${tCols} | ${verdict} |`;
      }),
      ``
    );
  } else if (isUiMotion) {
    lines.push(
      `## UI Motion Verification Summary`,
      ``,
      `| Variant | Preflight Check | Pixel Compare | Mode / Source | Front Mean Err (px / %) | Timing Err (start/end) | Direction & Turns | Real Observed Coverage | Easing & MaskReveal | Verdict |`,
      `|---|---|---|---|---|---|---|---|---|---|`,
      ...variants.map((v) => {
        const checkCol = formatCheckStatusLabel(v.checkStatus);
        if (v.checkStatus === "failed") {
          return `| ${v.variant} | ${checkCol} | UNVERIFIED (preflight failed) | not_run | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED (preflight check failed) |`;
        }
        if (v.checkStatus === "timeout") {
          return `| ${v.variant} | ${checkCol} | NOT_RUN (check timeout) | not_run | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | UNVERIFIED_TIMEOUT (preflight check timed out) |`;
        }
        if (v.renderStatus === "UNVERIFIED_TIMEOUT") {
          return `| ${v.variant} | ${checkCol} | NOT_RUN (render timeout) | not_run | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | UNVERIFIED_TIMEOUT (render stage timed out) |`;
        }
        const pix = v.pixelComparison;
        const pixCol = !pix || pix.status === "skipped" || pix.status === "not_run"
          ? `${(pix?.status ?? "skipped").toUpperCase()}`
          : pix.status === "UNVERIFIED_TIMEOUT"
            ? `UNVERIFIED_TIMEOUT (${pix.timeoutMs ?? "?"}ms)`
            : pix.rawOffset0
              ? `${(pix.rawOffset0.meanMismatch * 100).toFixed(2)}%${pix.isPreview ? " [PREVIEW]" : ""}`
              : `UNVERIFIED (${pix.status})`;
        const ui = v.uiMotionComparison;
        if (!ui || ui.referenceMatchStatus === "UNVERIFIED_TIMEOUT") {
          return `| ${v.variant} | ${checkCol} | ${pixCol} | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT (ui analysis timed out) |`;
        }
        const fe = ui.frontError;
        const frontCol = fe && fe.meanAbsErrorPx !== null
          ? `${fe.meanAbsErrorPx}px (${(fe.meanErrorAxisRatio * 100).toFixed(2)}%)`
          : "N/A (self-only)";
        const tim = ui.timing;
        const timCol = tim ? `${tim.startErrorMs ?? "N/A"}ms / ${tim.endErrorMs ?? "N/A"}ms` : "N/A";
        const seg = ui.segments;
        const dirCol = seg ? `[${(seg.renderedDirections || []).join(",")}] / turns=${seg.renderedTurnCount}` : "N/A";
        const cov = ui.coverage;
        const covCol = cov
          ? `rendered ${(cov.renderedObservedCoverage * 100).toFixed(1)}%${cov.overlapCoverage !== null ? ` / overlap ${(cov.overlapCoverage * 100).toFixed(1)}%` : ""}`
          : "N/A";
        const easeCol = seg ? `[${(seg.renderedEasingFamilies || []).join(",")}] / mask=${seg.maskRevealRendered}` : "N/A";
        const verdict = ui.verificationMode === "self-consistency-only"
          ? `SELF-ONLY (${ui.passSelfConsistency ? "self-ok" : "self-fail"}, ref unverified)`
          : ui.referenceMatchStatus === "invalid_reference"
            ? `INVALID (${(ui.failReasons || []).join("; ")})`
            : ui.referenceMatchStatus === "unverified_insufficient_data"
              ? `UNVERIFIED (${(ui.failReasons || []).join("; ")})`
              : ui.passUiMotion
                ? "PASS"
                : `FAIL (${(ui.failReasons || []).join("; ")})`;
        return `| ${v.variant} | ${checkCol} | ${pixCol} | ${ui.verificationMode} | ${frontCol} | ${timCol} | ${dirCol} | ${covCol} | ${easeCol} | ${verdict} |`;
      }),
      ``
    );
  } else {
    lines.push(
      `## Pixel Diff vs Reference Trajectory Diff (Separated)`,
      ``,
      `| Variant | Preflight Check | Theme (bg / dot) | Raw Offset=0 Pixel Mismatch | Raw Timing Err (start/end) | Auto-Align Offset & Mismatch | Ref Trajectory X/Y mean & max (px) | nRMSE (X/Y) | Coverage (ref / clone / overlap) | Easing (ref → clone) | Trajectory Verdict |`,
      `|---|---|---|---|---|---|---|---|---|---|---|`,
      ...variants.map((v) => {
        const checkCol = formatCheckStatusLabel(v.checkStatus);
        const themeBg = v.theme?.background ?? "-";
        const themeDot = v.theme?.dotColor ?? "-";
        if (v.checkStatus === "failed" || v.renderStatus === "unverified_preflight_failed") {
          return `| ${v.variant} | ${checkCol} | \`${themeBg}\` / \`${themeDot}\` | UNVERIFIED (preflight failed) | UNVERIFIED (preflight failed) | UNVERIFIED (preflight failed) | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED (preflight check failed) |`;
        }
        if (v.checkStatus === "timeout") {
          return `| ${v.variant} | ${checkCol} | \`${themeBg}\` / \`${themeDot}\` | NOT_RUN (check timeout) | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | UNVERIFIED_TIMEOUT (preflight check timed out) |`;
        }
        if (v.renderStatus === "UNVERIFIED_TIMEOUT") {
          return `| ${v.variant} | ${checkCol} | \`${themeBg}\` / \`${themeDot}\` | NOT_RUN (render timeout) | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | UNVERIFIED_TIMEOUT (render stage timed out) |`;
        }
        const pixStatus = v.pixelComparison?.status;
        const isPrev = Boolean(v.pixelComparison?.isPreview || isPreviewMode);
        const raw = v.pixelComparison?.rawOffset0;
        const auto = v.pixelComparison?.autoAligned;
        const pixMismatchCol = pixStatus === "UNVERIFIED_TIMEOUT"
          ? `UNVERIFIED_TIMEOUT (${v.pixelComparison.timeoutMs ?? "?"}ms)`
          : !raw
            ? `UNVERIFIED (${pixStatus ?? "failed"})`
            : isPrev
              ? `${(raw.meanMismatch * 100).toFixed(2)}% (PREVIEW ONLY)`
              : `${(raw.meanMismatch * 100).toFixed(2)}% (${raw.passPixels ? "PASS" : "FAIL"})`;
        const pixTimingCol = pixStatus === "UNVERIFIED_TIMEOUT"
          ? "UNVERIFIED_TIMEOUT"
          : !raw
            ? "UNVERIFIED"
            : isPrev
              ? `${raw.timingErrorS.startS}s / ${raw.timingErrorS.endS}s (PREVIEW)`
              : `${raw.timingErrorS.startS}s / ${raw.timingErrorS.endS}s (${raw.passTiming ? "PASS" : "FAIL"})`;
        const pixAutoCol = pixStatus === "UNVERIFIED_TIMEOUT"
          ? "UNVERIFIED_TIMEOUT"
          : !auto
            ? "UNVERIFIED"
            : `offset ${auto.offset}, ${(auto.meanMismatch * 100).toFixed(2)}%${isPrev ? " (PREVIEW)" : ""}`;

        const trk = v.trajectoryComparison;
        if (trk?.referenceMatchStatus === "UNVERIFIED_TIMEOUT") {
          const stageLabel = v.stages?.easing?.status === "timeout" ? "easing stage timed out" : "trajectory tracking timed out";
          return `| ${v.variant} | ${checkCol} | \`${themeBg}\` / \`${themeDot}\` | ${pixMismatchCol} | ${pixTimingCol} | ${pixAutoCol} | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT | UNVERIFIED_TIMEOUT (${stageLabel}) |`;
        }
        const rc = trk.referenceComparison;
        const xyErr = rc ? `X:${rc.x.meanAbsDiffPx}/${rc.x.maxAbsDiffPx}, Y:${rc.y.meanAbsDiffPx}/${rc.y.maxAbsDiffPx}` : "N/A (no ref-track)";
        const nrmse = rc ? `${rc.x.normalizedRmse} / ${rc.y.normalizedRmse}` : "N/A";
        const cov = rc
          ? `${(rc.coverage.reference.coverage * 100).toFixed(1)}% / ${(rc.coverage.clone.coverage * 100).toFixed(1)}% / ${(rc.coverage.effectiveOverlapCoverage * 100).toFixed(1)}%`
          : `${((trk.trackedFrames / Math.max(1, v.framesRendered)) * 100).toFixed(1)}%`;
        const easeCol = rc ? `${rc.easing.reference.family} → ${rc.easing.clone.family}` : `self:${trk.jointFit?.family ?? "unknown"}`;
        const verdict = trk.verificationMode === "self-consistency-only"
          ? `SELF-ONLY (${trk.passSelfConsistency ? "self-ok" : "self-fail"}, ref unverified)`
          : (trk.passTrajectory ? "PASS" : `FAIL (${trk.failReasons.join("; ")})`);
        return `| ${v.variant} | ${checkCol} | \`${themeBg}\` / \`${themeDot}\` | ${pixMismatchCol} | ${pixTimingCol} | ${pixAutoCol} | ${xyErr} | ${nrmse} | ${cov} | ${easeCol} | ${verdict} |`;
      }),
      ``
    );
  }

  if (failedChecks.length > 0) {
    lines.push(`## Preflight Check Failure`, ``);
    for (const v of failedChecks) {
      lines.push(`- **${v.variant}**: preflight check failed; render, pixel comparison, and trajectory verification were not executed.`);
      if (v.checkError) {
        const snippet = String(v.checkError).trim().split(/\r?\n/).slice(0, 12).join("\n");
        lines.push("", "```text", snippet, "```", "");
      }
    }
  }
  if (timedOutChecks.length > 0) {
    lines.push(`## Preflight Check Timeout`, ``);
    for (const v of timedOutChecks) {
      lines.push(`- **${v.variant}**: preflight check timed out; render and downstream stages were NOT executed (\`not_run\`).`);
      if (v.checkError) {
        lines.push("", "```text", String(v.checkError).trim(), "```", "");
      }
    }
  }
  return lines.join("\n");
}

const HELP = `
hyperframes-export.ts — local HyperFrames HTML + GSAP generator and verification runner (optional P2 / P4 module).

  bun hyperframes-export.ts generate --out <project-dir> [options]
    --motion-scene FILE     auto-generate editable multi-layer GSAP + camera + spring project from P4 motion-scene.json
    --video-track FILE      auto-read resolution, fps, ROI, and jointly fit start/duration/easing from P1 video-track.json
    --ui-motion FILE        auto-generate editable scaleX/scaleY or clip-path/beam animation from P4-2 ui-motion.json
    --timeline-mode MODE    for --ui-motion: shot-local (default, localTimeMs = sourceTimeMs - activeShot.startMs) | full-video
    --track FILE            optional capture.ts / P1 track.json (with --selector, default "#dot")
    --easing-json FILE      optional JSON output from easing.ts
    --selector CSS          selector to read from --track, default "#dot"
    --width N               canvas width px (default from video-track, else 320)
    --height N              canvas height px (default from video-track, else 180)
    --fps N                 frame rate (default from video-track, else 25)
    --duration-ms MS        total composition duration ms (default from real PTS + lastFrameDurationMs)
    --start-ms MS           manual override for motion start delay ms (omit for automatic fitting)
    --motion-duration-ms MS manual override for motion duration ms (omit for automatic fitting)
    --x PX                  initial dot left px (default from ROI/track, else 20)
    --y PX                  initial dot top px (default from ROI/track, else 70)
    --size PX               dot diameter px (default from ROI/track, else 40)
    --dx PX                 horizontal travel px (default from video-track/track, else 240)
    --dy PX                 vertical travel px (default from video-track/track, else 0)
    --ease NAME             manual override for easing name (omit for automatic fitting)
    --bg HEX                background color, default "#182536"
    --color HEX             dot / bar fill color, default "#ffba59"
    --source-note TEXT      provenance note recorded in motion-manifest.json

  bun hyperframes-export.ts verify --project <project-dir> --out <verify-dir> [options]
    --ref-frames DIR        reference PNG frames dir (required for motion.v1; optional for ui-motion.v1 / motion-scene.v1)
    --ref-track FILE        reference track.json for motion.v1 (without it, marks self-consistency-only)
    --ref-ui-ground-truth F independent reference JSON (reanimate.ui-motion.reference.v1) for ui-motion.v1
    --ref-motion FILE       independent truth JSON (reanimate.motion-fixture.v1) for motion-scene.v1 (without it, marks SELF-ONLY)
    --selector CSS          tracked selector name, default "#dot"
    --recolor-color HEX     also re-render a color-replaced variant and re-test trajectory vs pixel diff
    --recolor-bg HEX        optional background color for the recolored variant
    --hyperframes BIN       explicit path to hyperframes CLI or hyperframes.mjs
    --skip-check            skip hyperframes check/lint preflight
    --workers N             local render workers, default 1
    --compare-mode M        compare.ts mode: full (default) | preview (PREVIEW ONLY, not for formal acceptance)
    --diff-mode M           compare.ts diff PNG output: none (default in verify) | worst | all
    --check-timeout-ms MS   preflight check timeout ms, default 180000
    --render-timeout-ms MS  hyperframes render timeout ms, default 300000
    --frames-timeout-ms MS  frames.ts extraction timeout ms, default 180000
    --compare-timeout-ms MS compare.ts pixel diff timeout ms, default 300000 (timeout does NOT block trajectory eval)
    --track-timeout-ms MS   track-video.ts / analyze-ui-motion.ts timeout ms, default 180000
    --easing-timeout-ms MS  easing.ts timeout ms, default 180000 (timeout still emits full structured report)
    --max-mean-ratio R      max meanAbsDiff / distance ratio, default 0.05 (5%)
    --max-abs-ratio R       max maxAbsDiff / distance ratio, default 0.10 (10%)
    --max-nrmse R           max normalized RMSE, default 0.05
    --min-coverage R        min real observed trajectory coverage, default 0.95 (95%)
    --static-mean-px PX     mean absolute error tolerance for static/short axes, default 2
    --static-max-px PX      max absolute error tolerance for static/short axes, default 4
    --min-motion-px PX      minimum distance to classify an axis as moving, default 10

Requires a local installation of HyperFrames CLI (no cloud upload, no paid APIs).
`;

export function mapEasingToGsap(name: string): string {
  const s = name.trim().toLowerCase();
  if (!s || s === "linear" || s === "none" || s === "static") return "none";
  if (s.includes("easeoutexpo") || s.includes("'expo'")) return "expo.out";
  if (s.includes("easeinexpo")) return "expo.in";
  if (s.includes("easeinoutexpo")) return "expo.inOut";
  if (s.includes("easeoutquint")) return "power4.out";
  if (s.includes("easeinquint")) return "power4.in";
  if (s.includes("easeinoutquint")) return "power4.inOut";
  if (s.includes("easeoutquart")) return "power3.out";
  if (s.includes("easeinquart")) return "power3.in";
  if (s.includes("easeinoutquart")) return "power3.inOut";
  if (s.includes("easeoutcubic")) return "power2.out";
  if (s.includes("easeincubic")) return "power2.in";
  if (s.includes("easeinoutcubic")) return "power2.inOut";
  if (s.includes("power3.inout")) return "power3.inOut";
  if (s.includes("easeoutquad") || s === "ease-out") return "power1.out";
  if (s.includes("easeinquad") || s === "ease-in") return "power1.in";
  if (s.includes("easeinoutquad") || s === "ease-in-out" || s === "ease") return "power1.inOut";
  if (s.includes("easeinoutsine") || s.includes("cosine")) return "sine.inOut";
  if (s.includes("easeinsine")) return "sine.in";
  if (s.includes("easeoutsine")) return "sine.out";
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
    mode: "automatic" | "manual-override";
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

  // Note: GSAP 3.14.2 is served locally offline by HyperFrames' vendored npm bundle (bundledScripts.ts).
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

export interface UiMotionSegmentSpec {
  index: number;
  direction: string;
  startMs: number;
  endMs: number;
  sourceStartMs: number;
  sourceEndMs: number;
  localStartMs: number;
  localEndMs: number;
  durationMs: number;
  fromPx: number;
  toPx: number;
  fromPct: number;
  toPct: number;
  easingName: string;
  gsapEase: string;
}

export interface UiMotionProjectSpec {
  compositionId: string;
  kind: "progress-bar" | "scanner-sweep";
  axis: "x" | "y";
  anchor: "start" | "end";
  pattern: string;
  maskReveal: boolean;
  primitive: string;
  timelineMode: "shot-local" | "full-video";
  width: number;
  height: number;
  fps: number;
  totalDurationMs: number;
  sourceStartMs: number;
  sourceEndMs: number;
  lastFrameDurationMs: number;
  isVariableFrameRate: boolean;
  roi: { x: number; y: number; w: number; h: number };
  activeSpanPx: { start: number; end: number; lengthPx: number };
  segments: UiMotionSegmentSpec[];
  theme: {
    background: string;
    trackColor: string;
    fillColor: string;
    revealColor: string;
    glowColor: string;
  };
  provenance: {
    mode: "automatic" | "manual-override";
    sourceNote: string;
    uiMotionFile: string;
  };
}

export function renderUiMotionHtml(spec: UiMotionProjectSpec): string {
  const totalDurS = +(spec.totalDurationMs / 1000).toFixed(4);
  const segsJson = JSON.stringify(
    spec.segments.map((s) => ({
      startS: +(s.startMs / 1000).toFixed(4),
      durS: +(Math.max(0.001, s.durationMs) / 1000).toFixed(4),
      fromPct: s.fromPct,
      toPct: s.toPct,
      fromPx: s.fromPx,
      toPx: s.toPx,
      ease: mapEasingToGsap(s.gsapEase || s.easingName),
    }))
  );

  if (spec.kind === "progress-bar") {
    const isX = spec.axis === "x";
    const barX = isX ? spec.activeSpanPx.start : spec.roi.x;
    const barY = isX ? spec.roi.y : spec.activeSpanPx.start;
    const barW = isX ? Math.max(4, spec.activeSpanPx.lengthPx) : spec.roi.w;
    const barH = isX ? spec.roi.h : Math.max(4, spec.activeSpanPx.lengthPx);
    const origin = isX
      ? (spec.anchor === "start" ? "left center" : "right center")
      : (spec.anchor === "start" ? "center top" : "center bottom");
    const initFrac = spec.segments.length ? Math.max(0, Math.min(1, spec.segments[0].fromPct / 100)) : 0;

    const varDecls = [
      { id: "bgColor", type: "string", label: "Background Color", default: spec.theme.background },
      { id: "trackColor", type: "string", label: "Track Color", default: spec.theme.trackColor },
      { id: "fillColor", type: "string", label: "Fill Color", default: spec.theme.fillColor },
    ];
    const defaultsJson = JSON.stringify({
      bgColor: spec.theme.background,
      trackColor: spec.theme.trackColor,
      fillColor: spec.theme.fillColor,
    });
    const scaleProp = isX ? "scaleX" : "scaleY";

    return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${spec.width}, height=${spec.height}" />
    <title>Reanimate · HyperFrames UI Progress Bar Rebuild</title>
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>
    <style>
      :root {
        --bg-color: ${spec.theme.background};
        --track-color: ${spec.theme.trackColor};
        --fill-color: ${spec.theme.fillColor};
      }
      * { box-sizing: border-box; }
      body { margin: 0; background: var(--bg-color); overflow: hidden; }
      #root {
        position: relative;
        width: ${spec.width}px;
        height: ${spec.height}px;
        background: var(--bg-color);
        overflow: hidden;
      }
      #bar-track {
        position: absolute;
        left: ${barX}px;
        top: ${barY}px;
        width: ${barW}px;
        height: ${barH}px;
        background: var(--track-color);
        border-radius: 0px;
        overflow: hidden;
      }
      #bar-fill {
        position: absolute;
        inset: 0;
        background: var(--fill-color);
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
      data-composition-variables='${JSON.stringify(varDecls).replace(/'/g, "&apos;")}'
    >
      <div id="bar-track" class="clip" data-start="0" data-duration="${totalDurS}">
        <div id="bar-fill"></div>
      </div>
    </div>
    <script>
      const defaults = ${defaultsJson};
      const runtimeVars = (window.__hyperframes && typeof window.__hyperframes.getVariables === "function")
        ? Object.assign({}, defaults, window.__hyperframes.getVariables() || {})
        : defaults;
      document.documentElement.style.setProperty("--bg-color", runtimeVars.bgColor);
      document.documentElement.style.setProperty("--track-color", runtimeVars.trackColor);
      document.documentElement.style.setProperty("--fill-color", runtimeVars.fillColor);

      const segments = ${segsJson};
      const tl = gsap.timeline({ paused: true });
      gsap.set("#bar-fill", { transformOrigin: ${JSON.stringify(origin)}, ${scaleProp}: ${initFrac} });
      for (const seg of segments) {
        tl.fromTo(
          "#bar-fill",
          { ${scaleProp}: Math.max(0, Math.min(1, seg.fromPct / 100)) },
          {
            ${scaleProp}: Math.max(0, Math.min(1, seg.toPct / 100)),
            duration: seg.durS,
            ease: seg.ease,
            immediateRender: false,
          },
          seg.startS
        );
      }
      window.__timelines[${JSON.stringify(spec.compositionId)}] = tl;
    </script>
  </body>
</html>
`;
  }

  // Scanner-sweep composition: ONLY emit #reveal-layer and clip-path when spec.maskReveal === true (P4-B01 #8)
  const isY = spec.axis === "y";
  const axisTotal = isY ? spec.height : spec.width;
  const initPos = spec.segments.length ? spec.segments[0].fromPx : spec.activeSpanPx.start;
  const beamThickness = Math.max(4, Math.round(axisTotal * 0.015));
  const withMask = Boolean(spec.maskReveal);

  const varDecls = withMask
    ? [
        { id: "bgColor", type: "string", label: "Base Layer Color", default: spec.theme.background },
        { id: "revealColor", type: "string", label: "Reveal Mask Layer Color", default: spec.theme.revealColor },
        { id: "glowColor", type: "string", label: "Scanner Beam Color", default: spec.theme.glowColor },
      ]
    : [
        { id: "bgColor", type: "string", label: "Base Layer Color", default: spec.theme.background },
        { id: "glowColor", type: "string", label: "Scanner Beam Color", default: spec.theme.glowColor },
      ];
  const defaultsJson = JSON.stringify(
    withMask
      ? { bgColor: spec.theme.background, revealColor: spec.theme.revealColor, glowColor: spec.theme.glowColor }
      : { bgColor: spec.theme.background, glowColor: spec.theme.glowColor }
  );

  const revealCss = withMask
    ? `
      #reveal-layer {
        position: absolute;
        inset: 0;
        background: var(--reveal-color);
        background-image: linear-gradient(rgba(255,255,255,0.08) 1px, transparent 1px),
                          linear-gradient(90deg, rgba(255,255,255,0.08) 1px, transparent 1px);
        background-size: 24px 24px;
      }`
    : "";
  const revealDom = withMask
    ? `\n      <div id="reveal-layer" class="clip" data-start="0" data-duration="${totalDurS}"></div>`
    : "";
  const revealVarSet = withMask
    ? `\n      document.documentElement.style.setProperty("--reveal-color", runtimeVars.revealColor);`
    : "";
  const applyScanBody = withMask
    ? `
      const revealEl = document.getElementById("reveal-layer");
      const beamEl = document.getElementById("scan-beam");
      function applyScan() {
        const p = Math.max(0, Math.min(axisTotal, state.pos));
        if (isY) {
          revealEl.style.clipPath = "inset(0px 0px " + Math.max(0, axisTotal - p).toFixed(2) + "px 0px)";
          gsap.set(beamEl, { y: p - beamHalf });
        } else {
          revealEl.style.clipPath = "inset(0px " + Math.max(0, axisTotal - p).toFixed(2) + "px 0px 0px)";
          gsap.set(beamEl, { x: p - beamHalf });
        }
      }`
    : `
      const beamEl = document.getElementById("scan-beam");
      function applyScan() {
        const p = Math.max(0, Math.min(axisTotal, state.pos));
        if (isY) {
          gsap.set(beamEl, { y: p - beamHalf });
        } else {
          gsap.set(beamEl, { x: p - beamHalf });
        }
      }`;

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${spec.width}, height=${spec.height}" />
    <title>Reanimate · HyperFrames Scanner Sweep${withMask ? " & Mask Reveal" : " (Beam Only)"}</title>
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>
    <style>
      :root {
        --bg-color: ${spec.theme.background};${withMask ? `\n        --reveal-color: ${spec.theme.revealColor};` : ""}
        --glow-color: ${spec.theme.glowColor};
      }
      * { box-sizing: border-box; }
      body { margin: 0; background: var(--bg-color); overflow: hidden; }
      #root {
        position: relative;
        width: ${spec.width}px;
        height: ${spec.height}px;
        background: var(--bg-color);
        overflow: hidden;
      }
      #base-layer {
        position: absolute;
        inset: 0;
        background: var(--bg-color);
      }${revealCss}
      #scan-beam {
        position: absolute;
        left: 0;
        top: 0;
        width: ${isY ? `${spec.width}px` : `${beamThickness}px`};
        height: ${isY ? `${beamThickness}px` : `${spec.height}px`};
        background: #ffffff;
        box-shadow: 0 0 8px 2px var(--glow-color);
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
      data-composition-variables='${JSON.stringify(varDecls).replace(/'/g, "&apos;")}'
    >
      <div id="base-layer" class="clip" data-start="0" data-duration="${totalDurS}"></div>${revealDom}
      <div id="scan-beam" class="clip" data-start="0" data-duration="${totalDurS}"></div>
    </div>
    <script>
      const defaults = ${defaultsJson};
      const runtimeVars = (window.__hyperframes && typeof window.__hyperframes.getVariables === "function")
        ? Object.assign({}, defaults, window.__hyperframes.getVariables() || {})
        : defaults;
      document.documentElement.style.setProperty("--bg-color", runtimeVars.bgColor);${revealVarSet}
      document.documentElement.style.setProperty("--glow-color", runtimeVars.glowColor);

      const segments = ${segsJson};
      const isY = ${isY ? "true" : "false"};
      const axisTotal = ${axisTotal};
      const beamHalf = ${beamThickness / 2};
      const state = { pos: ${initPos} };${applyScanBody}
      applyScan();

      const tl = gsap.timeline({ paused: true, onUpdate: applyScan });
      for (const seg of segments) {
        tl.fromTo(
          state,
          { pos: seg.fromPx },
          {
            pos: seg.toPx,
            duration: seg.durS,
            ease: seg.ease,
            immediateRender: false,
            onUpdate: applyScan,
          },
          seg.startS
        );
      }
      window.__timelines[${JSON.stringify(spec.compositionId)}] = tl;
    </script>
  </body>
</html>
`;
}

export function writeUiMotionHyperframesProject(outDir: string, spec: UiMotionProjectSpec) {
  ensureDir(outDir);
  writeFileSync(join(outDir, "index.html"), renderUiMotionHtml(spec), "utf8");
  const manifest = {
    schema: "reanimate.hyperframes.ui-motion.manifest.v1",
    generatedAt: new Date().toISOString(),
    kind: spec.kind,
    axis: spec.axis,
    anchor: spec.anchor,
    pattern: spec.pattern,
    maskReveal: spec.maskReveal,
    primitive: spec.primitive,
    timelineMode: spec.timelineMode,
    inputResolution: { width: spec.width, height: spec.height },
    timebase: {
      fps: spec.fps,
      totalDurationMs: spec.totalDurationMs,
      expectedFrames: Math.round((spec.totalDurationMs / 1000) * spec.fps),
      sourceStartMs: spec.sourceStartMs,
      sourceEndMs: spec.sourceEndMs,
      lastFrameDurationMs: spec.lastFrameDurationMs,
      isVariableFrameRate: spec.isVariableFrameRate,
    },
    roi: spec.roi,
    activeSpanPx: spec.activeSpanPx,
    segments: spec.segments,
    theme: spec.theme,
    provenance: spec.provenance,
  };
  writeJson(join(outDir, "motion-manifest.json"), manifest);
  writeFileSync(
    join(outDir, "README.md"),
    [
      `# HyperFrames UI Motion Rebuild (${spec.kind} / ${spec.primitive})`,
      ``,
      `- Timeline Mode: \`${spec.timelineMode}\` (source window \`${spec.sourceStartMs}..${spec.sourceEndMs} ms\`)`,
      `- Resolution: ${spec.width}x${spec.height} @ ${spec.fps} fps (${spec.totalDurationMs} ms)`,
      `- Axis / Anchor / Pattern: \`${spec.axis}\` / \`${spec.anchor}\` / \`${spec.pattern}\` (maskReveal=${spec.maskReveal})`,
      `- Segments (${spec.segments.length}): ${spec.segments.map((s) => `local ${s.localStartMs}→${s.localEndMs}ms [src ${s.sourceStartMs}→${s.sourceEndMs}ms] ${s.fromPx}→${s.toPx}px (${s.gsapEase})`).join("; ")}`,
      `- Provenance: ${spec.provenance.sourceNote}`,
      ``,
    ].join("\n"),
    "utf8"
  );
  return manifest;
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
      `- Provenance (${spec.provenance.mode}): ${spec.provenance.sourceNote}`,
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
  const sourceParts: string[] = [];

  if (a["video-track"]) {
    const vt = readJson(abs(String(a["video-track"])));
    width = vt.video?.width ?? width;
    height = vt.video?.height ?? height;
    fps = Math.round(vt.video?.nominalFps || vt.video?.measuredFps || fps);
    if (vt.video?.frameCount && fps > 0) {
      totalDurationMs = Math.round((vt.video.frameCount / fps) * 1000);
    }
    if (vt.roi) initial = { x: vt.roi.x, y: vt.roi.y, w: vt.roi.w, h: vt.roi.h };
    const obsPoints = (vt.observations ?? []).map((o: any) => ({
      t: Number(o.tMs),
      x: o.status === "tracked" && typeof o.x === "number" ? o.x : null,
      y: o.status === "tracked" && typeof o.y === "number" ? o.y : null,
    }));
    const fit = fitMotionCurveFromPoints(obsPoints);
    if (!fit.isStatic) {
      startMs = fit.startMs;
      motionDurationMs = fit.durationMs;
      displacement = { dx: fit.dx, dy: fit.dy };
      measuredEasing = fit.easingName;
      easingRmse = fit.rmse;
    } else if (vt.summary?.displacement) {
      displacement = {
        dx: +Number(vt.summary.displacement.dx).toFixed(2),
        dy: +Number(vt.summary.displacement.dy).toFixed(2),
      };
      startMs = 0;
      motionDurationMs = 0;
      measuredEasing = "static";
      easingRmse = 0;
    }
    sourceParts.push(`video-track:${a["video-track"]}`);
  }

  if (a.track) {
    const tr = readJson(abs(String(a.track)));
    const sel = String(a.selector || tr.selectors?.[0] || "#dot");
    const samples = (tr.samples ?? []).filter((s: any) => s.els?.[sel]);
    if (samples.length >= 2) {
      const first = samples[0].els[sel];
      initial = { x: Math.round(first.x), y: Math.round(first.y), w: Math.round(first.w), h: Math.round(first.h) };
      const fit = fitMotionCurveFromPoints(extractTrackPoints(tr, sel));
      if (!fit.isStatic) {
        startMs = fit.startMs;
        motionDurationMs = fit.durationMs;
        displacement = { dx: fit.dx, dy: fit.dy };
        measuredEasing = fit.easingName;
        easingRmse = fit.rmse;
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
    if (ej.delayMs !== undefined && !a["video-track"]) startMs = Math.round(Number(ej.delayMs));
    if (ej.bestFits?.[0]?.durationMs !== undefined && !a["video-track"]) motionDurationMs = Math.round(Number(ej.bestFits[0].durationMs));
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
  const manualTimingOrCurve = overrides.some((f) => f === "start-ms" || f === "motion-duration-ms" || f === "ease");
  const mode: "automatic" | "manual-override" = sourceParts.length > 0 && !manualTimingOrCurve ? "automatic" : "manual-override";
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
      mode,
      sourceNote,
      videoTrack: a["video-track"] ? String(a["video-track"]) : undefined,
      track: a.track ? String(a.track) : undefined,
      easingJson: a["easing-json"] ? String(a["easing-json"]) : undefined,
      overrides,
    },
  };
}

function runCommandDetailed(cmd: string, args: string[], cwd: string, label: string, timeoutMs: number): CommandRunResult {
  const t0 = performance.now();
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 << 20, timeout: timeoutMs });
  const elapsedMs = +(performance.now() - t0).toFixed(1);
  const timedOut = isSpawnTimeout(res, elapsedMs, timeoutMs);
  if (timedOut) {
    return {
      ok: false,
      timedOut: true,
      status: res.status,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
      errorMessage: `${label} timed out after ${timeoutMs}ms (elapsed ${elapsedMs}ms)`,
      elapsedMs,
      timeoutMs,
    };
  }
  if (res.error) {
    return {
      ok: false,
      timedOut: false,
      status: res.status,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
      errorMessage: `${label} failed to start: ${res.error.message}`,
      elapsedMs,
      timeoutMs,
    };
  }
  if (res.status !== 0) {
    return {
      ok: false,
      timedOut: false,
      status: res.status,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
      errorMessage: `${label} failed (exit ${res.status}):\n${res.stderr}\n${res.stdout}`,
      elapsedMs,
      timeoutMs,
    };
  }
  return {
    ok: true,
    timedOut: false,
    status: 0,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    elapsedMs,
    timeoutMs,
  };
}

function runCommandOrThrow(cmd: string, args: string[], cwd: string, label: string, timeoutMs = 180000): string {
  const r = runCommandDetailed(cmd, args, cwd, label, timeoutMs);
  if (!r.ok) throw new Error(r.errorMessage || `${label} failed`);
  return r.stdout;
}

function inferRefTimebaseMeta(refTrackPath: string): TrackTimebaseMeta | undefined {
  const dir = dirname(refTrackPath);
  const vtPath = join(dir, "video-track.json");
  if (existsSync(vtPath)) {
    const vt = readJson(vtPath);
    return {
      fps: vt.video?.nominalFps || vt.video?.measuredFps || undefined,
      durationMs: vt.video?.durationMs,
      frameCount: vt.video?.frameCount,
      startMs: 0,
    };
  }
  const capPath = join(dir, "capture.json");
  if (existsSync(capPath)) {
    const cap = readJson(capPath);
    if (cap.clock === "virtual" && cap.rafHz && cap.duration) {
      return {
        fps: Number(cap.rafHz),
        durationMs: Number(cap.duration),
      };
    }
  }
  return undefined;
}

function runPixelComparisonStages(opts: {
  name: string;
  videoPath: string;
  refFrames?: string;
  fps: number;
  outDir: string;
  ws: VariantWorkspace;
  bun: string;
  timeouts: StageTimeouts;
  compareMode: "full" | "preview";
  diffMode: "none" | "worst" | "all";
  stages: VariantStageMap;
  stageTimingsMs: Record<string, number>;
}) {
  const isPreview = opts.compareMode === "preview";
  if (!opts.refFrames) {
    opts.stages.frames = { status: "skipped", elapsedMs: 0, timeoutMs: opts.timeouts.framesMs };
    opts.stages.compare = {
      status: "skipped",
      elapsedMs: 0,
      timeoutMs: opts.timeouts.compareMs,
      mode: opts.compareMode,
      isPreview,
    };
    return {
      status: "skipped" as const,
      mode: opts.compareMode,
      isPreview,
      formalAcceptanceEligible: false,
      diffMode: opts.diffMode,
      rawOffset0: null,
      autoAligned: null,
    };
  }

  const framesDir = join(opts.outDir, "frames");
  const framesRun = runCommandDetailed(
    opts.bun,
    [join(SCRIPTS_DIR, "frames.ts"), "--in", opts.videoPath, "--out", framesDir, "--fps", String(opts.fps)],
    opts.outDir,
    `frames.ts (${opts.name})`,
    opts.timeouts.framesMs
  );
  opts.stageTimingsMs.frames = framesRun.elapsedMs;
  registerFramesOutputs(opts.ws, framesDir);

  if (!framesRun.ok) {
    opts.stages.frames = {
      status: framesRun.timedOut ? "timeout" : "failed",
      elapsedMs: framesRun.elapsedMs,
      timeoutMs: opts.timeouts.framesMs,
      error: framesRun.errorMessage,
    };
    opts.stages.compare = {
      status: "not_run",
      elapsedMs: null,
      timeoutMs: opts.timeouts.compareMs,
      mode: opts.compareMode,
      isPreview,
      error: "blocked by frames extraction failure/timeout",
    };
    return framesRun.timedOut
      ? buildTimeoutPixelComparison({
          timeoutMs: opts.timeouts.framesMs,
          mode: opts.compareMode,
          diffMode: opts.diffMode,
          detail: framesRun.errorMessage || "frames.ts timed out",
          elapsedMs: framesRun.elapsedMs,
        })
      : {
          status: "failed" as const,
          mode: opts.compareMode,
          isPreview,
          formalAcceptanceEligible: false,
          diffMode: opts.diffMode,
          error: framesRun.errorMessage || "frames.ts failed",
          rawOffset0: null,
          autoAligned: null,
        };
  }
  opts.stages.frames = { status: "passed", elapsedMs: framesRun.elapsedMs, timeoutMs: opts.timeouts.framesMs };

  const cmpRawDir = join(opts.outDir, "compare-offset0");
  const cmpAutoDir = join(opts.outDir, "compare-auto");
  const cmpRun = runCommandDetailed(
    opts.bun,
    [
      join(SCRIPTS_DIR, "compare.ts"),
      "--ref", opts.refFrames,
      "--clone", framesDir,
      "--offset", "0",
      "--out", cmpRawDir,
      "--out-auto", cmpAutoDir,
      "--fps", String(opts.fps),
      "--mode", opts.compareMode,
      "--diff-mode", opts.diffMode,
    ],
    opts.outDir,
    `compare.ts (${opts.name})`,
    opts.timeouts.compareMs
  );
  opts.stageTimingsMs.compare = cmpRun.elapsedMs;
  registerCompareOutputs(opts.ws, cmpRawDir, opts.diffMode);
  registerCompareOutputs(opts.ws, cmpAutoDir, opts.diffMode === "all" ? "none" : opts.diffMode);
  if (!cmpRun.ok) {
    opts.stages.compare = {
      status: cmpRun.timedOut ? "timeout" : "failed",
      elapsedMs: cmpRun.elapsedMs,
      timeoutMs: opts.timeouts.compareMs,
      mode: opts.compareMode,
      isPreview,
      error: cmpRun.errorMessage,
    };
    return cmpRun.timedOut
      ? buildTimeoutPixelComparison({
          timeoutMs: opts.timeouts.compareMs,
          mode: opts.compareMode,
          diffMode: opts.diffMode,
          detail: cmpRun.errorMessage || "compare.ts timed out",
          elapsedMs: cmpRun.elapsedMs,
        })
      : {
          status: "failed" as const,
          mode: opts.compareMode,
          isPreview,
          formalAcceptanceEligible: false,
          diffMode: opts.diffMode,
          error: cmpRun.errorMessage || "compare.ts failed",
          rawOffset0: null,
          autoAligned: null,
        };
  }

  opts.stages.compare = {
    status: "passed",
    elapsedMs: cmpRun.elapsedMs,
    timeoutMs: opts.timeouts.compareMs,
    mode: opts.compareMode,
    isPreview,
  };
  const rawReport = readJson(join(cmpRawDir, "report.json"));
  const autoReport = readJson(join(cmpAutoDir, "report.json"));
  return {
    status: "compared" as const,
    mode: opts.compareMode,
    isPreview,
    formalAcceptanceEligible: !isPreview,
    acceptanceNotice: isPreview
      ? "PREVIEW_ONLY: downsampled preview comparison must NOT be used for formal full-resolution acceptance"
      : null,
    diffMode: opts.diffMode,
    elapsedMs: cmpRun.elapsedMs,
    performance: rawReport.performance ?? null,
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
  };
}

function evaluateVariant(opts: {
  name: string;
  projectDir: string;
  manifest: any;
  refFrames: string;
  refTrack?: string;
  selector: string;
  outDir: string;
  hf: { cmd: string; prefix: string[]; version: string };
  bun: string;
  workers: number;
  skipCheck: boolean;
  thresholds: TrajectoryThresholds;
  timeouts: StageTimeouts;
  compareMode: "full" | "preview";
  diffMode: "none" | "worst" | "all";
  variables?: Record<string, any>;
}) {
  const ws = prepareVariantWorkspace(opts.outDir);
  const workDir = ws.workDir;
  const attachArtifacts = (res: any, videoPath?: string) => {
    finalizeVariantWorkspace(ws);
    return {
      ...res,
      artifacts: {
        variantDir: ws.variantDir,
        workDir: ws.workDir,
        isolatedRun: ws.isolatedRun,
        renderVideo: videoPath && existsSync(videoPath) ? videoPath : null,
      },
    };
  };

  const fps = opts.manifest.timebase.fps;
  const roi = opts.manifest.motion.initial;
  const expectedDx = opts.manifest.motion.displacement.dx;
  const expectedDy = opts.manifest.motion.displacement.dy;
  const expectedStartMs = opts.manifest.motion.startMs;
  const expectedEndMs = opts.manifest.motion.endMs;
  const theme = opts.variables
    ? { background: opts.variables.bgColor, dotColor: opts.variables.dotColor }
    : opts.manifest.theme;
  const stageTimingsMs: Record<string, number> = {};
  const stages = createInitialStages(opts.timeouts, opts.compareMode);

  // 1. Preflight check (local lint + runtime validation)
  let checkStatus: CheckStatus = "skipped";
  if (opts.skipCheck) {
    stages.check = { status: "skipped", elapsedMs: 0, timeoutMs: opts.timeouts.checkMs };
  } else {
    const checkRun = runCommandDetailed(
      opts.hf.cmd,
      [...opts.hf.prefix, "check", "--no-craft", "--no-contrast", "--no-browser-gpu", "--json", opts.projectDir],
      opts.projectDir,
      `hyperframes check (${opts.name})`,
      opts.timeouts.checkMs
    );
    stageTimingsMs.check = checkRun.elapsedMs;
    if (!checkRun.ok) {
      if (checkRun.timedOut) {
        return attachArtifacts(
          buildPreflightTimeoutVariant({
            name: opts.name,
            theme,
            hyperframesVersion: opts.hf.version,
            checkError: checkRun.errorMessage || "preflight check timed out",
            timeouts: opts.timeouts,
            compareMode: opts.compareMode,
            elapsedMs: checkRun.elapsedMs,
            manifestKind: "motion",
          })
        );
      }
      const detail = `${checkRun.stderr}\n${checkRun.stdout}`.trim() || checkRun.errorMessage || "preflight check failed";
      return attachArtifacts(
        buildPreflightFailedVariant({
          name: opts.name,
          theme,
          hyperframesVersion: opts.hf.version,
          checkError: detail,
          timeouts: opts.timeouts,
          compareMode: opts.compareMode,
          elapsedMs: checkRun.elapsedMs,
        })
      );
    }
    checkStatus = "passed";
    stages.check = { status: "passed", elapsedMs: checkRun.elapsedMs, timeoutMs: opts.timeouts.checkMs };
  }
  const checkPassed = checkStatusToPassed(checkStatus);

  // 2. Local offline render to MP4
  const videoPath = join(workDir, "render.mp4");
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
    const varsFile = join(workDir, "variables.json");
    writeJson(varsFile, opts.variables);
    ws.registerFile(varsFile);
    renderArgs.push("--variables-file", varsFile);
  }
  const renderRun = runCommandDetailed(
    opts.hf.cmd,
    renderArgs,
    opts.projectDir,
    `hyperframes render (${opts.name})`,
    opts.timeouts.renderMs
  );
  stageTimingsMs.render = renderRun.elapsedMs;
  ws.registerFile(videoPath);
  if (!renderRun.ok) {
    stages.render = {
      status: renderRun.timedOut ? "timeout" : "failed",
      elapsedMs: renderRun.elapsedMs,
      timeoutMs: opts.timeouts.renderMs,
      error: renderRun.errorMessage,
    };
    if (renderRun.timedOut) {
      return attachArtifacts({
        variant: opts.name,
        theme,
        hyperframesVersion: opts.hf.version,
        checkStatus,
        checkPassed,
        renderStatus: "UNVERIFIED_TIMEOUT" as const,
        renderError: renderRun.errorMessage,
        framesRendered: 0,
        stageTimingsMs,
        stages,
        pixelComparison: {
          status: "not_run" as const,
          blockedBy: "render_timeout",
          mode: opts.compareMode,
          isPreview: opts.compareMode === "preview",
          formalAcceptanceEligible: false,
          rawOffset0: null,
          autoAligned: null,
        },
        trajectoryComparison: {
          ...buildTimeoutTrajectoryComparison({
            timeoutMs: opts.timeouts.renderMs,
            detail: renderRun.errorMessage || "hyperframes render timed out",
            elapsedMs: renderRun.elapsedMs,
          }),
          verificationMode: "not_run" as const,
          referenceMatchStatus: "not_run" as const,
          blockedBy: "render_timeout",
        },
      });
    }
    finalizeVariantWorkspace(ws);
    throw new Error(renderRun.errorMessage || `hyperframes render failed for ${opts.name}`);
  }
  if (!existsSync(videoPath)) {
    finalizeVariantWorkspace(ws);
    throw new Error(`render.mp4 missing for ${opts.name}`);
  }
  stages.render = { status: "passed", elapsedMs: renderRun.elapsedMs, timeoutMs: opts.timeouts.renderMs };

  // 3 & 4. Pixel comparison (independent of trajectory evaluation)
  const pixelComparison = runPixelComparisonStages({
    name: opts.name,
    videoPath,
    refFrames: opts.refFrames,
    fps,
    outDir: workDir,
    ws,
    bun: opts.bun,
    timeouts: opts.timeouts,
    compareMode: opts.compareMode,
    diffMode: opts.diffMode,
    stages,
    stageTimingsMs,
  });

  // 5. Track rendered video trajectory with optional OpenCV tracker (P1) — INDEPENDENT of pixel diff!
  const trackDir = join(workDir, "tracked");
  const trackRun = runCommandDetailed(
    opts.bun,
    [
      join(SCRIPTS_DIR, "track-video.ts"),
      "--in", videoPath,
      "--roi", `${roi.x},${roi.y},${roi.w},${roi.h}`,
      "--out", trackDir,
      "--selector", opts.selector,
      "--prop", "x",
    ],
    workDir,
    `track-video.ts (${opts.name})`,
    opts.timeouts.trackMs
  );
  stageTimingsMs.track = trackRun.elapsedMs;
  ws.registerFile(join(trackDir, "video-track.json"));
  ws.registerFile(join(trackDir, "track.json"));
  ws.registerFile(join(trackDir, "series-x.json"));
  if (trackRun.ok && trackRun.stdout) {
    try {
      const trkOut = JSON.parse(trackRun.stdout);
      for (const k of ["videoTrackFile", "trackFile", "seriesFile"]) {
        if (typeof trkOut?.[k] === "string") ws.registerFile(trkOut[k]);
      }
    } catch {}
  }
  if (!trackRun.ok) {
    stages.track = {
      status: trackRun.timedOut ? "timeout" : "failed",
      elapsedMs: trackRun.elapsedMs,
      timeoutMs: opts.timeouts.trackMs,
      error: trackRun.errorMessage,
    };
    stages.easing = { status: "not_run", elapsedMs: null, timeoutMs: opts.timeouts.easingMs };
    const trkFail = trackRun.timedOut
      ? buildTimeoutTrajectoryComparison({
          timeoutMs: opts.timeouts.trackMs,
          detail: trackRun.errorMessage || "track-video.ts timed out",
          elapsedMs: trackRun.elapsedMs,
        })
      : {
          ...buildTimeoutTrajectoryComparison({
            timeoutMs: opts.timeouts.trackMs,
            detail: trackRun.errorMessage || "track-video.ts failed",
            elapsedMs: trackRun.elapsedMs,
          }),
          verificationMode: "failed" as const,
          referenceMatchStatus: "failed" as const,
          failReasons: [trackRun.errorMessage || "track-video.ts failed"],
        };
    return attachArtifacts(
      {
        variant: opts.name,
        theme,
        hyperframesVersion: opts.hf.version,
        checkStatus,
        checkPassed,
        renderStatus: "rendered" as const,
        framesRendered: 0,
        stageTimingsMs,
        stages,
        pixelComparison,
        trajectoryComparison: trkFail,
      },
      videoPath
    );
  }
  stages.track = { status: "passed", elapsedMs: trackRun.elapsedMs, timeoutMs: opts.timeouts.trackMs };

  const vt = readJson(join(trackDir, "video-track.json"));
  const cloneTrackJson = readJson(join(trackDir, "track.json"));

  // 6. Easing stage (timeout/failure produces a complete structured report instead of crashing!)
  const easeArgs = [join(SCRIPTS_DIR, "easing.ts"), "--track", join(trackDir, "track.json"), "--selector", opts.selector, "--prop", "x"];
  if (opts.refTrack) easeArgs.push("--compare-track", opts.refTrack);
  const easeRun = runCommandDetailed(
    opts.bun,
    easeArgs,
    workDir,
    `easing.ts (${opts.name})`,
    opts.timeouts.easingMs
  );
  stageTimingsMs.easing = easeRun.elapsedMs;
  if (!easeRun.ok) {
    stages.easing = {
      status: easeRun.timedOut ? "timeout" : "failed",
      elapsedMs: easeRun.elapsedMs,
      timeoutMs: opts.timeouts.easingMs,
      error: easeRun.errorMessage,
    };
    const easeFail = easeRun.timedOut
      ? buildTimeoutTrajectoryComparison({
          timeoutMs: opts.timeouts.easingMs,
          detail: easeRun.errorMessage || "easing.ts timed out",
          elapsedMs: easeRun.elapsedMs,
        })
      : {
          ...buildTimeoutTrajectoryComparison({
            timeoutMs: opts.timeouts.easingMs,
            detail: easeRun.errorMessage || "easing.ts failed",
            elapsedMs: easeRun.elapsedMs,
          }),
          verificationMode: "failed" as const,
          referenceMatchStatus: "failed" as const,
          failReasons: [easeRun.errorMessage || "easing.ts failed"],
        };
    return attachArtifacts(
      {
        variant: opts.name,
        theme,
        hyperframesVersion: opts.hf.version,
        checkStatus,
        checkPassed,
        renderStatus: "rendered" as const,
        framesRendered: vt.video.frameCount,
        stageTimingsMs,
        stages,
        pixelComparison,
        trajectoryComparison: {
          ...easeFail,
          trackedFrames: vt.summary.trackedFrames,
          unknownFrames: vt.summary.unknownFrames,
          meanConfidence: vt.summary.meanTrackedConfidence,
          displacementPx: vt.summary.displacement,
        },
      },
      videoPath
    );
  }
  stages.easing = { status: "passed", elapsedMs: easeRun.elapsedMs, timeoutMs: opts.timeouts.easingMs };
  const easingEval = JSON.parse(easeRun.stdout);

  const dxErrPx = +(vt.summary.displacement.dx - expectedDx).toFixed(2);
  const dyErrPx = +(vt.summary.displacement.dy - expectedDy).toFixed(2);
  const startErrMs = vt.summary.motionWindow.startMs != null ? +(vt.summary.motionWindow.startMs - expectedStartMs).toFixed(1) : null;
  const endErrMs = vt.summary.motionWindow.endMs != null ? +(vt.summary.motionWindow.endMs - expectedEndMs).toFixed(1) : null;
  const frameMs = 1000 / fps;
  const cloneFit = fitMotionCurveFromPoints(extractTrackPoints(cloneTrackJson, opts.selector), opts.thresholds.minMotionDistancePx);
  const fitRmse = Math.min(cloneFit.rmse, easingEval.bestFits?.[0]?.rmse ?? Infinity);

  const passSelfConsistency =
    vt.summary.trackingRatio >= opts.thresholds.minCoverage &&
    Math.abs(dxErrPx) <= Math.max(5, Math.abs(expectedDx) * opts.thresholds.maxAbsRatio) &&
    Math.abs(dyErrPx) <= Math.max(5, Math.abs(expectedDy) * opts.thresholds.maxAbsRatio) &&
    (cloneFit.isStatic || (
      Math.abs(cloneFit.startMs - expectedStartMs) <= frameMs * 2 &&
      Math.abs(cloneFit.endMs - expectedEndMs) <= frameMs * 2 &&
      fitRmse < 0.05
    ));

  // Reference-aligned trajectory comparison (P0-B02)
  let referenceComparison = null;
  let verificationMode: "reference-trajectory-match" | "self-consistency-only" = "self-consistency-only";
  let referenceMatchStatus: "pass" | "fail" | "unverified_no_ref_track" | "unverified_insufficient_data" = "unverified_no_ref_track";
  let passReferenceMatch: boolean | null = null;
  let passTrajectory: boolean | null = null;
  let failReasons: string[] = [];

  if (opts.refTrack) {
    verificationMode = "reference-trajectory-match";
    const refTrackJson = readJson(opts.refTrack);
    const cloneMeta: TrackTimebaseMeta = {
      fps: vt.video?.nominalFps || vt.video?.measuredFps || fps,
      durationMs: vt.video?.durationMs,
      frameCount: vt.video?.frameCount,
      startMs: 0,
    };
    const refMeta = inferRefTimebaseMeta(opts.refTrack);
    referenceComparison = evaluateTrajectoryAgainstReference(
      extractTrackPoints(cloneTrackJson, opts.selector),
      extractTrackPoints(refTrackJson, opts.selector),
      opts.thresholds,
      { ref: refMeta, clone: cloneMeta }
    );
    passReferenceMatch = referenceComparison.passReferenceMatch;
    referenceMatchStatus = referenceComparison.verificationStatus === "unverified"
      ? "unverified_insufficient_data"
      : (passReferenceMatch ? "pass" : "fail");
    passTrajectory = passReferenceMatch;
    failReasons = referenceComparison.failReasons;
  } else {
    failReasons = ["no --ref-track provided: verified manifest self-consistency only (reference match unverified)"];
  }

  return attachArtifacts(
    {
      variant: opts.name,
      theme,
      hyperframesVersion: opts.hf.version,
      checkStatus,
      checkPassed,
      renderStatus: "rendered" as const,
      framesRendered: vt.video.frameCount,
      stageTimingsMs,
      stages,
      pixelComparison,
      trajectoryComparison: {
        verificationMode,
        referenceMatchStatus,
        trackedFrames: vt.summary.trackedFrames,
        unknownFrames: vt.summary.unknownFrames,
        meanConfidence: vt.summary.meanTrackedConfidence,
        displacementPx: vt.summary.displacement,
        displacementErrorPx: { dx: dxErrPx, dy: dyErrPx },
        motionWindowMs: vt.summary.motionWindow,
        timingErrorMs: { start: startErrMs, end: endErrMs },
        bestFitEasing: easingEval.bestFits?.[0] ?? null,
        jointFit: {
          easingName: cloneFit.easingName,
          gsapEase: cloneFit.gsapEase,
          family: cloneFit.family,
          startMs: cloneFit.startMs,
          durationMs: cloneFit.durationMs,
          rmse: cloneFit.rmse,
        },
        compareToRefTrack: easingEval.compare ?? null,
        referenceComparison,
        passSelfConsistency,
        passReferenceMatch,
        passTrajectory,
        failReasons,
      },
    },
    videoPath
  );
}

function evaluateUiMotionVariant(opts: {
  name: string;
  projectDir: string;
  manifest: any;
  refFrames?: string;
  independentRef?: IndependentUiReference | null;
  outDir: string;
  hf: { cmd: string; prefix: string[]; version: string };
  bun: string;
  workers: number;
  skipCheck: boolean;
  uiThresholds: UiMotionThresholds;
  timeouts: StageTimeouts;
  compareMode: "full" | "preview";
  diffMode: "none" | "worst" | "all";
  variables?: Record<string, any>;
}) {
  const ws = prepareVariantWorkspace(opts.outDir);
  const workDir = ws.workDir;
  const attachArtifacts = (res: any, videoPath?: string) => {
    finalizeVariantWorkspace(ws);
    return {
      ...res,
      artifacts: {
        variantDir: ws.variantDir,
        workDir: ws.workDir,
        isolatedRun: ws.isolatedRun,
        renderVideo: videoPath && existsSync(videoPath) ? videoPath : null,
      },
    };
  };

  const fps = opts.manifest.timebase.fps;
  const roi = opts.manifest.roi;
  const theme = opts.variables ? { ...opts.manifest.theme, ...opts.variables } : opts.manifest.theme;
  const stageTimingsMs: Record<string, number> = {};
  const stages = createInitialStages(opts.timeouts, opts.compareMode);

  // 1. Preflight check
  let checkStatus: CheckStatus = "skipped";
  if (opts.skipCheck) {
    stages.check = { status: "skipped", elapsedMs: 0, timeoutMs: opts.timeouts.checkMs };
  } else {
    const checkRun = runCommandDetailed(
      opts.hf.cmd,
      [...opts.hf.prefix, "check", "--no-craft", "--no-contrast", "--no-browser-gpu", "--json", opts.projectDir],
      opts.projectDir,
      `hyperframes check (${opts.name})`,
      opts.timeouts.checkMs
    );
    stageTimingsMs.check = checkRun.elapsedMs;
    if (!checkRun.ok) {
      if (checkRun.timedOut) {
        return attachArtifacts(
          buildPreflightTimeoutVariant({
            name: opts.name,
            theme,
            hyperframesVersion: opts.hf.version,
            checkError: checkRun.errorMessage || "preflight check timed out",
            timeouts: opts.timeouts,
            compareMode: opts.compareMode,
            elapsedMs: checkRun.elapsedMs,
            manifestKind: "ui-motion",
          })
        );
      }
      const detail = `${checkRun.stderr}\n${checkRun.stdout}`.trim() || checkRun.errorMessage || "preflight check failed";
      const failVar = buildPreflightFailedVariant({
        name: opts.name,
        theme,
        hyperframesVersion: opts.hf.version,
        checkError: detail,
        timeouts: opts.timeouts,
        compareMode: opts.compareMode,
        elapsedMs: checkRun.elapsedMs,
      });
      return attachArtifacts({
        ...failVar,
        uiMotionComparison: {
          verificationMode: "unverified_preflight_failed" as const,
          referenceMatchStatus: "unverified_preflight_failed" as const,
          passSelfConsistency: null,
          passReferenceMatch: null,
          passUiMotion: null,
          failReasons: ["preflight check failed; render and UI motion analysis were not executed"],
        },
      });
    }
    checkStatus = "passed";
    stages.check = { status: "passed", elapsedMs: checkRun.elapsedMs, timeoutMs: opts.timeouts.checkMs };
  }
  const checkPassed = checkStatusToPassed(checkStatus);

  // 2. Render locally to render.mp4
  const videoPath = join(workDir, "render.mp4");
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
    const varsFile = join(workDir, "variables.json");
    writeJson(varsFile, opts.variables);
    ws.registerFile(varsFile);
    renderArgs.push("--variables-file", varsFile);
  }
  const renderRun = runCommandDetailed(
    opts.hf.cmd,
    renderArgs,
    opts.projectDir,
    `hyperframes render (${opts.name})`,
    opts.timeouts.renderMs
  );
  stageTimingsMs.render = renderRun.elapsedMs;
  ws.registerFile(videoPath);
  if (!renderRun.ok) {
    stages.render = {
      status: renderRun.timedOut ? "timeout" : "failed",
      elapsedMs: renderRun.elapsedMs,
      timeoutMs: opts.timeouts.renderMs,
      error: renderRun.errorMessage,
    };
    if (renderRun.timedOut) {
      return attachArtifacts({
        variant: opts.name,
        theme,
        hyperframesVersion: opts.hf.version,
        checkStatus,
        checkPassed,
        renderStatus: "UNVERIFIED_TIMEOUT" as const,
        renderError: renderRun.errorMessage,
        framesRendered: 0,
        stageTimingsMs,
        stages,
        pixelComparison: {
          status: "not_run" as const,
          blockedBy: "render_timeout",
          mode: opts.compareMode,
          isPreview: opts.compareMode === "preview",
          formalAcceptanceEligible: false,
          rawOffset0: null,
          autoAligned: null,
        },
        uiMotionComparison: {
          verificationMode: "not_run" as const,
          referenceMatchStatus: "not_run" as const,
          blockedBy: "render_timeout",
          passSelfConsistency: null,
          passReferenceMatch: null,
          passUiMotion: null,
          failReasons: [`UNVERIFIED_TIMEOUT: ${renderRun.errorMessage || "render timed out"}`],
        },
      });
    }
    finalizeVariantWorkspace(ws);
    throw new Error(renderRun.errorMessage || `hyperframes render failed for ${opts.name}`);
  }
  if (!existsSync(videoPath)) {
    finalizeVariantWorkspace(ws);
    throw new Error(`render.mp4 missing for ${opts.name}`);
  }
  stages.render = { status: "passed", elapsedMs: renderRun.elapsedMs, timeoutMs: opts.timeouts.renderMs };

  // 3 & 4. Optional pixel comparison (if --ref-frames was provided); timeout never blocks UI analysis!
  const pixelComparison = runPixelComparisonStages({
    name: opts.name,
    videoPath,
    refFrames: opts.refFrames,
    fps,
    outDir: workDir,
    ws,
    bun: opts.bun,
    timeouts: opts.timeouts,
    compareMode: opts.compareMode,
    diffMode: opts.diffMode,
    stages,
    stageTimingsMs,
  });

  // 5. Re-analyze the rendered video via analyze-ui-motion.ts
  const uiAnalysisDir = join(workDir, "ui-analysis");
  const analyzeArgs = [
    join(SCRIPTS_DIR, "analyze-ui-motion.ts"),
    "--in", videoPath,
    "--out", uiAnalysisDir,
    "--kind", String(opts.manifest.kind),
    "--axis", String(opts.manifest.axis),
    "--no-detect-shots",
  ];
  if (roi && typeof roi.x === "number") {
    analyzeArgs.push("--roi", `${roi.x},${roi.y},${roi.w},${roi.h}`);
  }
  if (opts.manifest.kind === "progress-bar" && opts.manifest.anchor) {
    analyzeArgs.push("--anchor", String(opts.manifest.anchor));
  }
  const analyzeRun = runCommandDetailed(
    opts.bun,
    analyzeArgs,
    workDir,
    `analyze-ui-motion.ts (${opts.name})`,
    opts.timeouts.trackMs
  );
  stageTimingsMs.track = analyzeRun.elapsedMs;
  ws.registerFile(join(uiAnalysisDir, "ui-motion.json"));
  ws.registerFile(join(uiAnalysisDir, "series-front.json"));
  ws.registerFile(join(uiAnalysisDir, "series-front-local.json"));
  if (analyzeRun.ok && analyzeRun.stdout) {
    try {
      const anOut = JSON.parse(analyzeRun.stdout);
      for (const k of ["uiMotionFile", "seriesFile", "seriesLocalFile"]) {
        if (typeof anOut?.[k] === "string") ws.registerFile(anOut[k]);
      }
    } catch {}
  }
  if (!analyzeRun.ok) {
    stages.track = {
      status: analyzeRun.timedOut ? "timeout" : "failed",
      elapsedMs: analyzeRun.elapsedMs,
      timeoutMs: opts.timeouts.trackMs,
      error: analyzeRun.errorMessage,
    };
    stages.easing = { status: "not_run", elapsedMs: null, timeoutMs: opts.timeouts.easingMs };
    return attachArtifacts(
      {
        variant: opts.name,
        theme,
        hyperframesVersion: opts.hf.version,
        checkStatus,
        checkPassed,
        renderStatus: "rendered" as const,
        framesRendered: 0,
        stageTimingsMs,
        stages,
        pixelComparison,
        uiMotionComparison: {
          verificationMode: analyzeRun.timedOut ? ("UNVERIFIED_TIMEOUT" as const) : ("failed" as const),
          referenceMatchStatus: analyzeRun.timedOut ? ("UNVERIFIED_TIMEOUT" as const) : ("failed" as const),
          passSelfConsistency: null,
          passReferenceMatch: null,
          passUiMotion: null,
          failReasons: [analyzeRun.errorMessage || "analyze-ui-motion.ts failed"],
        },
      },
      videoPath
    );
  }
  stages.track = { status: "passed", elapsedMs: analyzeRun.elapsedMs, timeoutMs: opts.timeouts.trackMs };
  stages.easing = { status: "passed", elapsedMs: 0, timeoutMs: opts.timeouts.easingMs };

  const renderedAnalysis = readJson(join(uiAnalysisDir, "ui-motion.json"));
  const uiMotionComparison = evaluateUiMotionAgainstReference({
    renderedAnalysis,
    manifest: opts.manifest,
    independentReference: opts.independentRef,
    thresholds: opts.uiThresholds,
  });

  return attachArtifacts(
    {
      variant: opts.name,
      theme,
      hyperframesVersion: opts.hf.version,
      checkStatus,
      checkPassed,
      renderStatus: "rendered" as const,
      framesRendered: renderedAnalysis.video?.frameCount ?? 0,
      stageTimingsMs,
      stages,
      pixelComparison,
      uiMotionComparison,
    },
    videoPath
  );
}

function buildFittedCurveEvalScene(rawScene: any) {
  if (!rawScene || rawScene.schema !== "reanimate.motion-scene.v1") return null;
  const clone = structuredClone(rawScene);
  for (const tid of Object.keys(clone.targets || {})) {
    const tDoc = clone.targets[tid];
    const curves = tDoc?.curves;
    if (!curves || !Array.isArray(tDoc.observations)) continue;
    const byFrame = (c: any) => {
      const m = new Map<number, number>();
      for (const s of c?.sampled || []) m.set(Number(s.frame), Number(s.value));
      return m;
    };
    const mx = byFrame(curves.x);
    const my = byFrame(curves.y);
    const ms = byFrame(curves.scale);
    const ma = byFrame(curves.angleDeg);
    const useLocal = curves.coordinateBasis === "local";
    for (const o of tDoc.observations) {
      if (o.status !== "tracked") continue;
      const f = Number(o.frame);
      const targetPose = useLocal && o.local ? o.local : o.screen;
      if (!targetPose) continue;
      if (mx.has(f)) targetPose.x = mx.get(f);
      if (my.has(f)) targetPose.y = my.get(f);
      if (ms.has(f)) targetPose.scale = ms.get(f);
      if (ma.has(f) && o.validity?.angle !== false) targetPose.angleDeg = ma.get(f);
    }
  }
  return clone;
}

function evaluateMotionSceneVariant(opts: {
  name: string;
  projectDir: string;
  manifest: any;
  refFrames?: string;
  refMotionTruth?: any | null;
  outDir: string;
  hf: { cmd: string; prefix: string[]; version: string };
  bun: string;
  workers: number;
  skipCheck: boolean;
  timeouts: StageTimeouts;
  compareMode: "full" | "preview";
  diffMode: "none" | "worst" | "all";
  variables?: Record<string, any>;
}) {
  const ws = prepareVariantWorkspace(opts.outDir);
  const workDir = ws.workDir;
  const attachArtifacts = (res: any, videoPath?: string) => {
    finalizeVariantWorkspace(ws);
    return {
      ...res,
      artifacts: {
        variantDir: ws.variantDir,
        workDir: ws.workDir,
        isolatedRun: ws.isolatedRun,
        renderVideo: videoPath && existsSync(videoPath) ? videoPath : null,
      },
    };
  };

  const fps = opts.manifest.timebase.fps;
  const theme = opts.variables ? { ...opts.manifest.theme, ...opts.variables } : opts.manifest.theme;
  const stageTimingsMs: Record<string, number> = {};
  const stages = createInitialStages(opts.timeouts, opts.compareMode);

  // 1. Preflight check
  let checkStatus: CheckStatus = "skipped";
  if (opts.skipCheck) {
    stages.check = { status: "skipped", elapsedMs: 0, timeoutMs: opts.timeouts.checkMs };
  } else {
    const checkRun = runCommandDetailed(
      opts.hf.cmd,
      [...opts.hf.prefix, "check", "--no-craft", "--no-contrast", "--no-browser-gpu", "--json", opts.projectDir],
      opts.projectDir,
      `hyperframes check (${opts.name})`,
      opts.timeouts.checkMs
    );
    stageTimingsMs.check = checkRun.elapsedMs;
    if (!checkRun.ok) {
      if (checkRun.timedOut) {
        const tVar = buildPreflightTimeoutVariant({
          name: opts.name,
          theme,
          hyperframesVersion: opts.hf.version,
          checkError: checkRun.errorMessage || "preflight check timed out",
          timeouts: opts.timeouts,
          compareMode: opts.compareMode,
          elapsedMs: checkRun.elapsedMs,
        });
        return attachArtifacts({
          ...tVar,
          motionSceneComparison: {
            verificationMode: "not_run" as const,
            referenceMatchStatus: "not_run" as const,
            blockedBy: "check_timeout",
            passMotionScene: null,
            failReasons: [`preflight check timed out (${checkRun.errorMessage}); render and re-track were not executed`],
          },
        });
      }
      const detail = `${checkRun.stderr}\n${checkRun.stdout}`.trim() || checkRun.errorMessage || "preflight check failed";
      const failVar = buildPreflightFailedVariant({
        name: opts.name,
        theme,
        hyperframesVersion: opts.hf.version,
        checkError: detail,
        timeouts: opts.timeouts,
        compareMode: opts.compareMode,
        elapsedMs: checkRun.elapsedMs,
      });
      return attachArtifacts({
        ...failVar,
        motionSceneComparison: {
          verificationMode: "unverified_preflight_failed" as const,
          referenceMatchStatus: "unverified_preflight_failed" as const,
          passMotionScene: null,
          failReasons: ["preflight check failed; render and motion-scene re-tracking were not executed"],
        },
      });
    }
    checkStatus = "passed";
    stages.check = { status: "passed", elapsedMs: checkRun.elapsedMs, timeoutMs: opts.timeouts.checkMs };
  }
  const checkPassed = checkStatusToPassed(checkStatus);

  // 2. Render locally to render.mp4
  const videoPath = join(workDir, "render.mp4");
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
    const varsFile = join(workDir, "variables.json");
    writeJson(varsFile, opts.variables);
    ws.registerFile(varsFile);
    renderArgs.push("--variables-file", varsFile);
  }
  const renderRun = runCommandDetailed(
    opts.hf.cmd,
    renderArgs,
    opts.projectDir,
    `hyperframes render (${opts.name})`,
    opts.timeouts.renderMs
  );
  stageTimingsMs.render = renderRun.elapsedMs;
  ws.registerFile(videoPath);
  if (!renderRun.ok) {
    stages.render = {
      status: renderRun.timedOut ? "timeout" : "failed",
      elapsedMs: renderRun.elapsedMs,
      timeoutMs: opts.timeouts.renderMs,
      error: renderRun.errorMessage,
    };
    if (renderRun.timedOut) {
      return attachArtifacts({
        variant: opts.name,
        theme,
        hyperframesVersion: opts.hf.version,
        checkStatus,
        checkPassed,
        renderStatus: "UNVERIFIED_TIMEOUT" as const,
        renderError: renderRun.errorMessage,
        framesRendered: 0,
        stageTimingsMs,
        stages,
        pixelComparison: {
          status: "not_run" as const,
          blockedBy: "render_timeout",
          mode: opts.compareMode,
          isPreview: opts.compareMode === "preview",
          formalAcceptanceEligible: false,
          rawOffset0: null,
          autoAligned: null,
        },
        motionSceneComparison: {
          verificationMode: "not_run" as const,
          referenceMatchStatus: "not_run" as const,
          blockedBy: "render_timeout",
          passMotionScene: null,
          failReasons: [`UNVERIFIED_TIMEOUT: ${renderRun.errorMessage || "render timed out"}`],
        },
      });
    }
    finalizeVariantWorkspace(ws);
    throw new Error(renderRun.errorMessage || `hyperframes render failed for ${opts.name}`);
  }
  if (!existsSync(videoPath)) {
    finalizeVariantWorkspace(ws);
    throw new Error(`render.mp4 missing for ${opts.name}`);
  }
  stages.render = { status: "passed", elapsedMs: renderRun.elapsedMs, timeoutMs: opts.timeouts.renderMs };

  // 3 & 4. Optional pixel comparison (separated from motion error; never blocks re-tracking!)
  const pixelComparison = runPixelComparisonStages({
    name: opts.name,
    videoPath,
    refFrames: opts.refFrames,
    fps,
    outDir: workDir,
    ws,
    bun: opts.bun,
    timeouts: opts.timeouts,
    compareMode: opts.compareMode,
    diffMode: opts.diffMode,
    stages,
    stageTimingsMs,
  });

  // 5. Independently re-track rendered video using ONLY manifest-exported target ROIs (NEVER truth.json!)
  const retrackTargetsPath = join(workDir, "retrack-targets.json");
  writeJson(retrackTargetsPath, {
    schema: "reanimate.targets.v1",
    targets: (opts.manifest.targets || []).map((t: any) => ({
      id: t.id,
      initFrame: Number(t.initFrame ?? 0),
      roi: t.roi,
    })),
  });
  ws.registerFile(retrackTargetsPath);

  const retrackDir = join(workDir, "retracked");
  const trackRun = runCommandDetailed(
    opts.bun,
    [
      join(SCRIPTS_DIR, "track-video.ts"),
      "--in", videoPath,
      "--targets", retrackTargetsPath,
      "--motion", "similarity",
      "--camera", "auto",
      "--out", retrackDir,
    ],
    workDir,
    `track-video.ts motion-scene re-track (${opts.name})`,
    opts.timeouts.trackMs
  );
  stageTimingsMs.track = trackRun.elapsedMs;
  const retrackedScenePath = join(retrackDir, "motion-scene.json");
  ws.registerFile(retrackedScenePath);

  if (!trackRun.ok || !existsSync(retrackedScenePath)) {
    stages.track = {
      status: trackRun.timedOut ? "timeout" : "failed",
      elapsedMs: trackRun.elapsedMs,
      timeoutMs: opts.timeouts.trackMs,
      error: trackRun.errorMessage,
    };
    stages.easing = { status: "not_run", elapsedMs: null, timeoutMs: opts.timeouts.easingMs };
    return attachArtifacts(
      {
        variant: opts.name,
        theme,
        hyperframesVersion: opts.hf.version,
        checkStatus,
        checkPassed,
        renderStatus: "rendered" as const,
        framesRendered: 0,
        stageTimingsMs,
        stages,
        pixelComparison,
        motionSceneComparison: {
          verificationMode: trackRun.timedOut ? ("UNVERIFIED_TIMEOUT" as const) : ("failed" as const),
          referenceMatchStatus: trackRun.timedOut ? ("UNVERIFIED_TIMEOUT" as const) : ("failed" as const),
          passMotionScene: null,
          failReasons: [trackRun.errorMessage || "motion-scene re-tracking failed"],
        },
      },
      videoPath
    );
  }
  stages.track = { status: "passed", elapsedMs: trackRun.elapsedMs, timeoutMs: opts.timeouts.trackMs };
  stages.easing = { status: "passed", elapsedMs: 0, timeoutMs: opts.timeouts.easingMs };

  const renderedScene = readJson(retrackedScenePath);
  const assetMode = opts.manifest.provenance?.assetMode || "procedural-geometric-proxy";

  // 6. Score rawObserved, fittedCurves, and renderedRetrack separately (or SELF-ONLY if no --ref-motion)
  if (!opts.refMotionTruth) {
    const renderedSummaryTargets = Object.entries<any>(renderedScene.targets || {})
      .map(([id, td]) => `${id}:${(td.summary?.activeShotCoverage * 100).toFixed(1)}%`)
      .join(", ");
    return attachArtifacts(
      {
        variant: opts.name,
        theme,
        hyperframesVersion: opts.hf.version,
        checkStatus,
        checkPassed,
        renderStatus: "rendered" as const,
        framesRendered: renderedScene.video?.frameCount ?? 0,
        stageTimingsMs,
        stages,
        pixelComparison,
        motionSceneComparison: {
          verificationMode: "self-consistency-only" as const,
          referenceMatchStatus: "unverified_no_ref_motion" as const,
          assetMode,
          renderedCameraStatus: renderedScene.camera?.status ?? "unknown",
          renderedSummaryTargets,
          rawObserved: null,
          fittedCurves: null,
          renderedRetrack: null,
          passMotionScene: null,
          failReasons: [
            "no independent --ref-motion provided: reporting SELF-ONLY (cannot report independent reference PASS)",
          ],
        },
      },
      videoPath
    );
  }

  const truth = opts.refMotionTruth;
  const truthHasBounce = (truth.frames || []).length > 35 &&
    (truth.frames[0]?.objects || []).some((o: any, idx: number) => {
      const scales = truth.frames.map((f: any) => Number(f.objects?.[idx]?.screen?.scale ?? 1));
      return Math.min(...scales) < 0.9 && Math.max(...scales) > 1.03;
    });
  const evalOpts = {
    requireCameraCheck: true,
    requireBounceCheck: truthHasBounce,
  };

  let rawObservedEval = null;
  let fittedCurvesEval = null;
  const origSceneFile = opts.manifest.provenance?.motionSceneFile;
  if (origSceneFile && existsSync(origSceneFile)) {
    try {
      const origScene = readJson(origSceneFile);
      rawObservedEval = evaluateMotionSceneAgainstTruth(origScene, truth, evalOpts);
      const fittedDoc = buildFittedCurveEvalScene(origScene);
      if (fittedDoc) fittedCurvesEval = evaluateMotionSceneAgainstTruth(fittedDoc, truth, evalOpts);
    } catch {}
  }

  const renderedRetrackEval = evaluateMotionSceneAgainstTruth(renderedScene, truth, evalOpts);

  return attachArtifacts(
    {
      variant: opts.name,
      theme,
      hyperframesVersion: opts.hf.version,
      checkStatus,
      checkPassed,
      renderStatus: "rendered" as const,
      framesRendered: renderedScene.video?.frameCount ?? 0,
      stageTimingsMs,
      stages,
      pixelComparison,
      motionSceneComparison: {
        verificationMode: "independent-reference-match" as const,
        referenceMatchStatus: renderedRetrackEval.pass ? ("pass" as const) : ("fail" as const),
        assetMode,
        rawObserved: rawObservedEval,
        fittedCurves: fittedCurvesEval,
        renderedRetrack: renderedRetrackEval,
        passMotionScene: renderedRetrackEval.pass,
        failReasons: renderedRetrackEval.failReasons,
      },
    },
    videoPath
  );
}

if (import.meta.main) {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a._[0];
  if (a.help || !cmd) usage(HELP);

  if (cmd === "generate") {
    if (!a.out) usage(HELP);
    const outDir = abs(String(a.out));
    if (a["motion-scene"]) {
      const msFile = abs(String(a["motion-scene"]));
      const sceneDoc = readJson(msFile);
      const manifest = writeMotionSceneHyperframesProject(outDir, sceneDoc, {
        compositionId: String(a.id || "main"),
        bgColor: a.bg ? String(a.bg) : undefined,
        amplitudeScale: a["amplitude-scale"] !== undefined ? num(a["amplitude-scale"], 1.0) : 1.0,
        sourceNote: a["source-note"] ? String(a["source-note"]) : undefined,
        motionSceneFile: String(a["motion-scene"]),
        texturedBackground: a["textured-bg"] === "true" ? true : a["textured-bg"] === "false" ? false : undefined,
      });
      console.log(JSON.stringify({ out: outDir, html: join(outDir, "index.html"), manifest: join(outDir, "motion-manifest.json"), spec: manifest }, null, 2));
    } else if (a["ui-motion"]) {
      const uiFile = abs(String(a["ui-motion"]));
      const um = readJson(uiFile);
      const timelineModeRaw = String(a["timeline-mode"] || "shot-local").toLowerCase();
      if (timelineModeRaw !== "shot-local" && timelineModeRaw !== "full-video") {
        throw new Error(`--timeline-mode must be "shot-local" or "full-video" (got "${timelineModeRaw}")`);
      }
      const timelineMode: "shot-local" | "full-video" = timelineModeRaw;
      const fps = Math.max(1, Math.round(num(a.fps, um.video?.nominalFps || um.video?.measuredFps || 25)));
      const frameMs = 1000 / fps;
      const shotStartMs = Number(um.activeShot?.sourceStartMs ?? um.activeShot?.startMs ?? 0);
      const shotLastFrameDurMs = Number(um.activeShot?.lastFrameDurationMs ?? um.video?.lastFrameDurationMs ?? frameMs);
      const computedShotDurationMs =
        um.activeShot?.durationMs !== undefined && um.activeShot?.sourceEndMs !== undefined
          ? Number(um.activeShot.durationMs)
          : um.activeShot?.endMs !== undefined
            ? Math.max(frameMs, Number(um.activeShot.endMs) - shotStartMs + (um.activeShot?.sourceLastFrameMs !== undefined ? 0 : shotLastFrameDurMs))
            : ((um.activeShot?.frameCount || um.video?.frameCount || Math.round(fps * 2)) / fps) * 1000;
      const computedVideoDurationMs =
        um.video?.totalDurationMs !== undefined
          ? Number(um.video.totalDurationMs)
          : um.video?.durationMs !== undefined
            ? Number(um.video.durationMs) + shotLastFrameDurMs
            : computedShotDurationMs;

      const defaultTotalMs = timelineMode === "shot-local" ? computedShotDurationMs : computedVideoDurationMs;
      const totalDurationMs = Math.round(num(a["duration-ms"], defaultTotalMs));
      const sourceStartMs = timelineMode === "shot-local" ? shotStartMs : 0;
      const sourceEndMs = timelineMode === "shot-local"
        ? Number(um.activeShot?.sourceEndMs ?? +(shotStartMs + totalDurationMs).toFixed(3))
        : Number(um.video?.totalDurationMs ?? totalDurationMs);

      const rawSegments: any[] = Array.isArray(um.segments) ? um.segments : [];
      const mappedSegments: UiMotionSegmentSpec[] = rawSegments.map((s: any, idx: number) => {
        const srcS = Number(s.sourceStartMs ?? s.startMs ?? 0);
        const srcE = Number(s.sourceEndMs ?? s.endMs ?? srcS);
        const locS = s.localStartMs !== undefined ? Number(s.localStartMs) : +(srcS - shotStartMs).toFixed(3);
        const locE = s.localEndMs !== undefined ? Number(s.localEndMs) : +(srcE - shotStartMs).toFixed(3);
        const activeStartMs = timelineMode === "shot-local" ? locS : srcS;
        const activeEndMs = timelineMode === "shot-local" ? locE : srcE;
        const durMs = +(activeEndMs - activeStartMs).toFixed(3);

        // P4-B02 #6: NEVER silently clip broken timeline bounds!
        if (activeStartMs < -1.0 || activeEndMs > totalDurationMs + shotLastFrameDurMs + 1.0 || durMs < -1.0) {
          throw new Error(
            `Segment #${idx} timeline [${activeStartMs}..${activeEndMs}ms] (mode=${timelineMode}, source=[${srcS}..${srcE}ms], shotStart=${shotStartMs}ms) exceeds project duration ${totalDurationMs}ms; refusing to silently clip`
          );
        }
        return {
          index: Number(s.index ?? idx),
          direction: String(s.direction || "increasing"),
          startMs: Math.max(0, +activeStartMs.toFixed(3)),
          endMs: Math.max(0, +activeEndMs.toFixed(3)),
          sourceStartMs: +srcS.toFixed(3),
          sourceEndMs: +srcE.toFixed(3),
          localStartMs: +locS.toFixed(3),
          localEndMs: +locE.toFixed(3),
          durationMs: Math.max(0, durMs),
          fromPx: Number(s.fromPx),
          toPx: Number(s.toPx),
          fromPct: Number(s.fromPct),
          toPct: Number(s.toPct),
          easingName: String(s.easingName || "linear"),
          gsapEase: String(s.gsapEase || mapEasingToGsap(String(s.easingName || "linear"))),
        };
      });

      const kind: "progress-bar" | "scanner-sweep" = um.kind === "progress-bar" ? "progress-bar" : "scanner-sweep";
      const maskReveal = Boolean(um.maskReveal);
      const axis: "x" | "y" = um.axis === "y" ? "y" : "x";
      const primitive =
        kind === "progress-bar"
          ? (axis === "x" ? "scaleX" : "scaleY")
          : (maskReveal ? "clip-path+beam" : "beam-only");

      const uiSpec: UiMotionProjectSpec = {
        compositionId: String(a.id || "main"),
        kind,
        axis,
        anchor: um.anchor === "end" ? "end" : "start",
        pattern: String(um.pattern || "monotonic-increasing"),
        maskReveal,
        primitive,
        timelineMode,
        width: Math.round(num(a.width, um.video?.width || 360)),
        height: Math.round(num(a.height, um.video?.height || 480)),
        fps,
        totalDurationMs,
        sourceStartMs,
        sourceEndMs,
        lastFrameDurationMs: shotLastFrameDurMs,
        isVariableFrameRate: Boolean(um.activeShot?.isVariableFrameRate ?? um.video?.isVariableFrameRate),
        roi: um.roi || { x: 0, y: 0, w: um.video?.width || 360, h: um.video?.height || 480 },
        activeSpanPx: um.activeSpanPx || { start: 0, end: 100, lengthPx: 100 },
        segments: mappedSegments,
        theme: {
          background: String(a.bg || "#182536"),
          trackColor: String(a["track-color"] || "#241e18"),
          fillColor: String(a.color || "#f5b841"),
          revealColor: String(a["reveal-color"] || "#0a3347"),
          glowColor: String(a["glow-color"] || "#00f0ff"),
        },
        provenance: {
          mode: "automatic",
          sourceNote: String(a["source-note"] || `ui-motion:${a["ui-motion"]}`),
          uiMotionFile: String(a["ui-motion"]),
        },
      };
      const manifest = writeUiMotionHyperframesProject(outDir, uiSpec);
      console.log(JSON.stringify({ out: outDir, html: join(outDir, "index.html"), manifest: join(outDir, "motion-manifest.json"), spec: manifest }, null, 2));
    } else {
      const spec = buildSpecFromArgs(a);
      const manifest = writeHyperframesProject(outDir, spec);
      console.log(JSON.stringify({ out: outDir, html: join(outDir, "index.html"), manifest: join(outDir, "motion-manifest.json"), spec: manifest }, null, 2));
    }
  } else if (cmd === "verify") {
    if (!a.project || !a.out) usage(HELP);
    const projectDir = abs(String(a.project));
    const outDirRaw = abs(String(a.out));
    const refFrames = a["ref-frames"] ? abs(String(a["ref-frames"])) : undefined;
    const refTrack = a["ref-track"] ? abs(String(a["ref-track"])) : undefined;
    const refUiGroundTruthPath = a["ref-ui-ground-truth"] ? abs(String(a["ref-ui-ground-truth"])) : undefined;
    const refMotionPath = a["ref-motion"] ? abs(String(a["ref-motion"])) : undefined;
    const hyperframesExplicit = a.hyperframes ? String(a.hyperframes) : undefined;
    const plannedVariants = a["recolor-color"] || a["recolor-bg"] ? ["original", "recolored"] : ["original"];

    // P4-B06: Validate ALL input/output path conflicts BEFORE any mkdir, cleanup, or write!
    validateVerifyPaths({
      outDir: outDirRaw,
      variantNames: plannedVariants,
      inputs: [
        { label: "--project", path: projectDir },
        { label: "--ref-frames", path: refFrames },
        { label: "--ref-track", path: refTrack },
        { label: "--ref-ui-ground-truth", path: refUiGroundTruthPath },
        { label: "--ref-motion", path: refMotionPath },
        { label: "--hyperframes", path: hyperframesExplicit && existsSync(hyperframesExplicit) ? abs(hyperframesExplicit) : undefined },
      ],
    });

    const manifestPath = join(projectDir, "motion-manifest.json");
    if (!existsSync(manifestPath)) throw new Error(`motion-manifest.json missing in ${projectDir}`);
    const manifest = readJson(manifestPath);
    const manifestSchema = String(manifest.schema || "reanimate.hyperframes.manifest.v1");
    const isUiMotionManifest = manifestSchema === "reanimate.hyperframes.ui-motion.manifest.v1";
    const isMotionSceneManifest = manifestSchema === "reanimate.hyperframes.motion-scene.manifest.v1";
    if (!isUiMotionManifest && !isMotionSceneManifest && !refFrames) usage(HELP);

    const independentUiRef: IndependentUiReference | null = refUiGroundTruthPath ? readJson(refUiGroundTruthPath) : null;
    const independentMotionRef: any | null = refMotionPath ? readJson(refMotionPath) : null;

    const outDir = ensureDir(outDirRaw);
    cleanManagedReportFiles(outDir);

    const selector = String(a.selector || "#dot");
    const hf = resolveHyperframesCommand(a.hyperframes ? String(a.hyperframes) : undefined);
    const bun = resolveBun();
    const workers = num(a.workers, 1);
    const skipCheck = !!a["skip-check"];
    const compareModeRaw = String(a["compare-mode"] || "full").toLowerCase();
    if (compareModeRaw !== "full" && compareModeRaw !== "preview") {
      throw new Error(`--compare-mode must be "full" or "preview" (got "${compareModeRaw}")`);
    }
    const compareMode: "full" | "preview" = compareModeRaw;
    const diffModeRaw = String(a["diff-mode"] || "none").toLowerCase();
    if (diffModeRaw !== "none" && diffModeRaw !== "worst" && diffModeRaw !== "all") {
      throw new Error(`--diff-mode must be "none", "worst", or "all" (got "${diffModeRaw}")`);
    }
    const diffMode: "none" | "worst" | "all" = diffModeRaw;

    const trackTimeoutMs = Math.max(1, Math.round(num(a["track-timeout-ms"], DEFAULT_STAGE_TIMEOUTS.trackMs)));
    const timeouts: StageTimeouts = {
      checkMs: Math.max(1, Math.round(num(a["check-timeout-ms"], DEFAULT_STAGE_TIMEOUTS.checkMs))),
      renderMs: Math.max(1, Math.round(num(a["render-timeout-ms"], DEFAULT_STAGE_TIMEOUTS.renderMs))),
      framesMs: Math.max(1, Math.round(num(a["frames-timeout-ms"], DEFAULT_STAGE_TIMEOUTS.framesMs))),
      compareMs: Math.max(1, Math.round(num(a["compare-timeout-ms"], DEFAULT_STAGE_TIMEOUTS.compareMs))),
      trackMs: trackTimeoutMs,
      easingMs: Math.max(1, Math.round(num(a["easing-timeout-ms"], trackTimeoutMs))),
    };

    const thresholds: TrajectoryThresholds = {
      maxMeanAbsRatio: num(a["max-mean-ratio"], DEFAULT_TRAJECTORY_THRESHOLDS.maxMeanAbsRatio),
      maxAbsRatio: num(a["max-abs-ratio"], DEFAULT_TRAJECTORY_THRESHOLDS.maxAbsRatio),
      maxNormalizedRmse: num(a["max-nrmse"], DEFAULT_TRAJECTORY_THRESHOLDS.maxNormalizedRmse),
      minCoverage: num(a["min-coverage"], DEFAULT_TRAJECTORY_THRESHOLDS.minCoverage),
      minMotionDistancePx: num(a["min-motion-px"], DEFAULT_TRAJECTORY_THRESHOLDS.minMotionDistancePx),
      staticMeanAbsPx: num(a["static-mean-px"], DEFAULT_TRAJECTORY_THRESHOLDS.staticMeanAbsPx),
      staticMaxAbsPx: num(a["static-max-px"], DEFAULT_TRAJECTORY_THRESHOLDS.staticMaxAbsPx),
      requireEasingFamilyMatch: a["require-easing-family-match"] === "false" ? false : DEFAULT_TRAJECTORY_THRESHOLDS.requireEasingFamilyMatch,
    };

    const uiThresholds: UiMotionThresholds = {
      maxMeanErrorAxisRatio: num(a["max-ui-mean-ratio"], DEFAULT_UI_MOTION_THRESHOLDS.maxMeanErrorAxisRatio),
      maxTimingErrorFrames: num(a["max-ui-timing-frames"], DEFAULT_UI_MOTION_THRESHOLDS.maxTimingErrorFrames),
      minCoverage: num(a["min-coverage"], DEFAULT_UI_MOTION_THRESHOLDS.minCoverage),
      maxEasingRmse: num(a["max-nrmse"], DEFAULT_UI_MOTION_THRESHOLDS.maxEasingRmse),
      requireEasingFamilyMatch: thresholds.requireEasingFamilyMatch,
    };

    let variants: any[];
    if (isMotionSceneManifest) {
      const baseline = evaluateMotionSceneVariant({
        name: "original",
        projectDir,
        manifest,
        refFrames,
        refMotionTruth: independentMotionRef,
        outDir: join(outDir, "original"),
        hf,
        bun,
        workers,
        skipCheck,
        timeouts,
        compareMode,
        diffMode,
      });
      variants = [baseline];
      if (baseline.checkStatus !== "failed" && baseline.checkStatus !== "timeout" && baseline.renderStatus === "rendered" && (a["recolor-color"] || a["recolor-bg"])) {
        const recoloredVars: Record<string, any> = {
          bgColor: String(a["recolor-bg"] || manifest.theme.background),
          amplitudeScale: manifest.theme.amplitudeScale ?? 1.0,
        };
        const firstT = (manifest.targets || [])[0];
        if (firstT && a["recolor-color"]) {
          recoloredVars[`color_${String(firstT.id).replace(/[^a-zA-Z0-9_-]/g, "_")}`] = String(a["recolor-color"]);
        }
        variants.push(
          evaluateMotionSceneVariant({
            name: "recolored",
            projectDir,
            manifest,
            refFrames,
            refMotionTruth: independentMotionRef,
            outDir: join(outDir, "recolored"),
            hf,
            bun,
            workers,
            skipCheck: true,
            timeouts,
            compareMode,
            diffMode,
            variables: recoloredVars,
          })
        );
      }
    } else if (isUiMotionManifest) {
      const baseline = evaluateUiMotionVariant({
        name: "original",
        projectDir,
        manifest,
        refFrames,
        independentRef: independentUiRef,
        outDir: join(outDir, "original"),
        hf,
        bun,
        workers,
        skipCheck,
        uiThresholds,
        timeouts,
        compareMode,
        diffMode,
      });
      variants = [baseline];
      if (baseline.checkStatus !== "failed" && baseline.checkStatus !== "timeout" && baseline.renderStatus === "rendered" && (a["recolor-color"] || a["recolor-bg"])) {
        const recoloredVars = manifest.kind === "progress-bar"
          ? {
              bgColor: String(a["recolor-bg"] || manifest.theme.background),
              trackColor: manifest.theme.trackColor,
              fillColor: String(a["recolor-color"] || manifest.theme.fillColor),
            }
          : manifest.maskReveal
            ? {
                bgColor: String(a["recolor-bg"] || manifest.theme.background),
                revealColor: manifest.theme.revealColor,
                glowColor: String(a["recolor-color"] || manifest.theme.glowColor),
              }
            : {
                bgColor: String(a["recolor-bg"] || manifest.theme.background),
                glowColor: String(a["recolor-color"] || manifest.theme.glowColor),
              };
        variants.push(
          evaluateUiMotionVariant({
            name: "recolored",
            projectDir,
            manifest,
            refFrames,
            independentRef: independentUiRef,
            outDir: join(outDir, "recolored"),
            hf,
            bun,
            workers,
            skipCheck: true,
            uiThresholds,
            timeouts,
            compareMode,
            diffMode,
            variables: recoloredVars,
          })
        );
      }
    } else {
      const baseline = evaluateVariant({
        name: "original",
        projectDir,
        manifest,
        refFrames: refFrames!,
        refTrack,
        selector,
        outDir: join(outDir, "original"),
        hf,
        bun,
        workers,
        skipCheck,
        thresholds,
        timeouts,
        compareMode,
        diffMode,
      });
      variants = [baseline];
      if (baseline.checkStatus !== "failed" && baseline.checkStatus !== "timeout" && baseline.renderStatus === "rendered" && (a["recolor-color"] || a["recolor-bg"])) {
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
            refFrames: refFrames!,
            refTrack,
            selector,
            outDir: join(outDir, "recolored"),
            hf,
            bun,
            workers,
            skipCheck: true,
            thresholds,
            timeouts,
            compareMode,
            diffMode,
            variables: recoloredVars,
          })
        );
      }
    }

    const preflightFailed = variants[0]?.checkStatus === "failed";
    const preflightTimedOut = variants[0]?.checkStatus === "timeout";
    const timedOutStages: string[] = [];
    for (const v of variants) {
      if (v.stages) {
        for (const [k, rec] of Object.entries<any>(v.stages)) {
          if (rec?.status === "timeout") timedOutStages.push(`${v.variant}.${k}`);
        }
      }
    }
    const anyTimeout = timedOutStages.length > 0;
    const overallStatus = preflightFailed
      ? "failed_preflight"
      : preflightTimedOut
        ? "timeout_preflight"
        : anyTimeout
          ? "completed_with_timeout"
          : "completed";

    const summaryReport = {
      schema: "reanimate.hyperframes.verification.v3",
      manifestSchema,
      overallStatus,
      timedOutStages,
      hyperframesVersion: hf.version,
      inputResolution: manifest.inputResolution,
      timebase: manifest.timebase,
      provenance: manifest.provenance,
      timeouts,
      compareMode,
      isPreviewCompare: compareMode === "preview",
      formalPixelAcceptanceEligible: compareMode === "full",
      diffMode,
      thresholds: isMotionSceneManifest ? DEFAULT_MOTION_SCENE_THRESHOLDS : isUiMotionManifest ? uiThresholds : thresholds,
      variants,
    };
    writeJson(join(outDir, "verification-report.json"), summaryReport);
    writeFileSync(join(outDir, "verification-report.md"), renderVerificationMarkdown(summaryReport), "utf8");
    console.log(JSON.stringify(summaryReport, null, 2));
    if (preflightFailed) {
      console.error(`hyperframes check failed for ${projectDir}; wrote failed/unverified verification report to ${outDir}`);
      process.exitCode = 1;
    }
  } else {
    usage(HELP);
  }
}
