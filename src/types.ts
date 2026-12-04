/** Shared data model. Everything here is plain JSON-serialisable. */

export type PromptTarget = "seedance" | "kling" | "both";
export type VisionMode = "off" | "auto";

export type CameraMove =
  | "static"
  | "handheld"
  | "pan-left"
  | "pan-right"
  | "whip-pan-left"
  | "whip-pan-right"
  | "tilt-up"
  | "tilt-down"
  | "whip-tilt-up"
  | "whip-tilt-down"
  | "zoom-in"
  | "zoom-out"
  | "dolly-in"
  | "dolly-out";

export type ShotSize = "ECU" | "CU" | "MS" | "WS" | "EWS";
export type CameraAngle = "eye-level" | "low" | "high";
export type FocalClass = "wide" | "normal" | "tele";
export type DepthOfField = "shallow" | "medium" | "deep";
export type KomaCadence = "on 1s" | "on 2s" | "on 3s" | "mixed" | "held";
export type CutSource = "scene" | "diff";

export interface SourceInfo {
  file: string;
  path: string;
  container: string;
  codec: string;
  width: number;
  height: number;
  /** Display aspect ratio label after rotation / pixel aspect, e.g. "16:9". */
  aspectRatio: string;
  fps: number;
  duration: number;
  frameCount: number;
  hasAudio: boolean;
  rotation: number;
  sizeBytes: number;
}

/** A cut boundary: the time of the first frame of the incoming shot. */
export interface Cut {
  time: number;
  confidence: number;
  sources: CutSource[];
}

/** Camera and subject motion for one shot. Signed values are normalised to -1..1. */
export interface MotionRecord {
  label: CameraMove;
  /** Weaker simultaneous moves, e.g. ["tilt-up", "handheld"]. */
  secondary: string[];
  /** + = camera pans right, - = pans left. 1.0 ≈ one frame width per second. */
  pan: number;
  /** + = camera tilts up, - = tilts down. 1.0 ≈ one frame height per second. */
  tilt: number;
  /** + = zoom / push in, - = zoom / pull out. 1.0 ≈ 100% scale change per second. */
  zoom: number;
  /** 0..1 high-frequency camera jitter. */
  shake: number;
  /** 0..1 motion that does not follow the camera model (people, objects). */
  subject: number;
  /** Dominant direction of the independent motion, if any. */
  subjectDirection: "left" | "right" | "up" | "down" | "none";
  /** 0..1 depth parallax: how much the scene deviates from a flat global move. */
  parallax: number;
  /** 0..1 overall frame-to-frame change. */
  energy: number;
  /** 0..1 how much textured, matchable image the estimate rests on. */
  confidence: number;
  raw: {
    /** Frame widths per second, + = camera right. */
    panSpeed: number;
    /** Frame heights per second, + = camera up. */
    tiltSpeed: number;
    /** Relative scale change per second, + = in. */
    zoomRate: number;
    /** RMS jitter in fractions of the frame width per analysed frame. */
    jitter: number;
    pairs: number;
    validPairs: number;
  };
}

export interface NormalizedBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FramingRecord {
  shotSize: ShotSize;
  angle: CameraAngle;
  focalClass: FocalClass;
  /** Rough full-frame-equivalent range for the focal class, in millimetres. */
  focalLengthMm: [number, number];
  depthOfField: DepthOfField;
  /** Composition notes such as "rule of thirds (left third)", "balanced headroom". */
  composition: string[];
  subjectBox: NormalizedBox | null;
  subjectCentroid: { x: number; y: number } | null;
  /** Fraction of the frame height above the subject box. */
  headroom: number | null;
  /** 0..1 left/right mirror similarity. */
  symmetry: number;
  confidence: { shotSize: number; angle: number; focal: number };
  /** Raw cues behind the classification, for debugging and transparency. */
  cues: {
    focusSpread: number;
    subjectArea: number;
    horizon: number | null;
    parallax: number;
  };
  /** "heuristic" unless a vision adapter overrode shot size or angle. */
  source: "heuristic" | "vision";
}

export interface PaletteColor {
  hex: string;
  name: string;
  /** Share of sampled pixels, 0..1. */
  weight: number;
  lab: [number, number, number];
}

export interface PaletteRecord {
  colors: PaletteColor[];
  /** 0..1 mean colourfulness: (max - min) of the RGB channels. */
  saturation: number;
  /** -1 (cool) .. +1 (warm). */
  temperature: number;
  temperatureLabel: "cool" | "neutral" | "warm";
  /** Correlated colour temperature of the average colour; only meaningful near neutral. */
  kelvin: number;
  /** 0..1 spread between the 5th and 95th luminance percentiles. */
  contrast: number;
  /** 0..1 mean L*. */
  brightness: number;
}

export interface LightingRecord {
  key: "low-key" | "mid-key" | "high-key";
  quality: "soft" | "medium" | "hard";
  direction: "left" | "right" | "top" | "bottom" | "even";
  description: string;
}

export interface KomaBreak {
  time: number;
  frame: number;
  from: KomaCadence | "hold";
  to: KomaCadence | "hold";
}

/** Frame-hold ("koma-uchi") analysis: is the motion drawn on 1s, 2s or 3s? */
export interface KomaAnalysis {
  cadence: KomaCadence;
  /** Share of moving frames exposed on ones / twos / threes / longer holds. */
  grid: { ones: number; twos: number; threes: number; holds: number };
  /** New images per second while moving. */
  drawingsPerSecond: number;
  /** Share of the shot spent in holds of 4+ koma. */
  heldRatio: number;
  breaks: KomaBreak[];
}

export interface ShotRhythm {
  duration: number;
  frames: number;
  /** Shot length in units of the clip's estimated cut beat, when one was found. */
  beats: number | null;
  onGrid: boolean | null;
  /** Shot length divided by the median length of its neighbours. */
  deviation: number;
  isBreak: boolean;
  breakKind: "hold" | "burst" | null;
  koma: KomaAnalysis;
}

export interface VisionDescription {
  subject: string;
  action: string;
  setting?: string;
  lighting?: string;
  style?: string;
  mood?: string;
  shotSize?: ShotSize;
  angle?: CameraAngle;
}

export interface ShotRecord {
  id: string;
  index: number;
  in: number;
  out: number;
  duration: number;
  inFrame: number;
  /** Exclusive. */
  outFrame: number;
  inTimecode: string;
  outTimecode: string;
  /** Confidence of the cut that opens / closes the shot (1 at clip edges). */
  inConfidence: number;
  outConfidence: number;
  confidence: number;
  cutSources: CutSource[];
  motion: MotionRecord;
  framing: FramingRecord;
  palette: PaletteRecord;
  lighting: LightingRecord;
  rhythm: ShotRhythm;
  /** Present only when a vision adapter ran. */
  vision?: VisionDescription;
}

export interface RhythmBreak {
  shotIndex: number;
  time: number;
  kind: "hold" | "burst" | "off-grid";
  ratio: number;
  note: string;
}

export interface ClipRhythm {
  shotCount: number;
  cutCount: number;
  cutsPerSecond: number;
  cutsPerMinute: number;
  averageShotLength: number;
  medianShotLength: number;
  minShotLength: number;
  maxShotLength: number;
  /** Coefficient of variation of the shot lengths. */
  variation: number;
  cadence: string;
  /** Estimated cut beat; null when the cuts do not sit on a regular grid. */
  beat: { period: number; bpm: number; fit: number } | null;
  shotLengths: number[];
  breaks: RhythmBreak[];
  koma: {
    cadence: KomaCadence;
    grid: { ones: number; twos: number; threes: number; holds: number };
    drawingsPerSecond: number;
  };
}

export interface ColorScriptEntry {
  time: number;
  shotIndex: number;
  dominant: string;
  average: string;
  brightness: number;
  saturation: number;
  temperature: number;
}

export interface AnalysisResult {
  source: SourceInfo;
  shots: ShotRecord[];
  rhythm: ClipRhythm;
  colorScript: ColorScriptEntry[];
  vision: { used: boolean; adapter: string | null };
  warnings: string[];
}

export interface ShotPrompt {
  target: "seedance" | "kling";
  subject: string;
  action: string;
  camera: string;
  lens: string;
  lighting: string;
  color: string;
  /** Generation length in whole seconds, clamped to what the target accepts. */
  duration: number;
  /** Length of the reference shot in seconds. */
  sourceDuration: number;
  aspectRatio: string;
  negative: string;
  /** The assembled, paste-ready prompt. */
  text: string;
}
