/**
 * Motion detection. Everything here is pure: no files, clocks or processes.
 * Time comes in with each frame, which keeps cooldown behaviour testable.
 */
import type { Image } from './image.js';

export interface MotionConfig {
  /** Brightness change (0-255) at which a block counts as changed. */
  pixelThreshold: number;
  /** Fraction of blocks (0-1) that must change before it counts as motion. */
  minChangedRatio: number;
  /** Minimum time between two events. */
  cooldownSeconds: number;
  /** Pixels are averaged in NxN blocks first, which suppresses sensor noise. */
  blockSize: number;
}

interface Grid {
  columns: number;
  rows: number;
  values: Float32Array;
}

export interface DetectorState {
  previous: Grid | null;
  lastEventTimeMs: number | null;
}

export type Outcome = 'baseline' | 'still' | 'cooldown' | 'event';

export interface Detection {
  outcome: Outcome;
  /** Fraction of the frame that changed, 0-1. */
  score: number;
}

export const initialState: DetectorState = { previous: null, lastEventTimeMs: null };

/** Convert to brightness and average each block. Partial edge blocks are kept. */
export function toGrid(image: Image, blockSize: number): Grid {
  const { width, height, channels, data } = image;
  const columns = Math.ceil(width / blockSize);
  const rows = Math.ceil(height / blockSize);
  const values = new Float32Array(columns * rows);
  for (let y = 0; y < height; y++) {
    const rowStart = Math.floor(y / blockSize) * columns;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * channels;
      const luma =
        channels === 1
          ? data[i]!
          : 0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!;
      values[rowStart + Math.floor(x / blockSize)]! += luma;
    }
  }
  for (let row = 0; row < rows; row++) {
    const blockHeight = Math.min(blockSize, height - row * blockSize);
    for (let column = 0; column < columns; column++) {
      const blockWidth = Math.min(blockSize, width - column * blockSize);
      values[row * columns + column]! /= blockWidth * blockHeight;
    }
  }
  return { columns, rows, values };
}

export function changedRatio(a: Grid, b: Grid, pixelThreshold: number): number {
  let changed = 0;
  for (let i = 0; i < a.values.length; i++) {
    if (Math.abs(a.values[i]! - b.values[i]!) >= pixelThreshold) changed++;
  }
  return changed / a.values.length;
}

/** Compare one frame with the one before it and return the next state. */
export function detect(
  state: DetectorState,
  image: Image,
  timeMs: number,
  config: MotionConfig,
): { state: DetectorState; detection: Detection } {
  const current = toGrid(image, config.blockSize);
  const { previous, lastEventTimeMs } = state;

  // The first frame, or a change of resolution, only sets the baseline.
  if (!previous || previous.columns !== current.columns || previous.rows !== current.rows) {
    return {
      state: { previous: current, lastEventTimeMs },
      detection: { outcome: 'baseline', score: 0 },
    };
  }

  const score = changedRatio(previous, current, config.pixelThreshold);
  let outcome: Outcome = 'still';
  if (score >= config.minChangedRatio) {
    const coolingDown =
      lastEventTimeMs !== null && timeMs - lastEventTimeMs < config.cooldownSeconds * 1000;
    outcome = coolingDown ? 'cooldown' : 'event';
  }
  return {
    state: {
      previous: current,
      lastEventTimeMs: outcome === 'event' ? timeMs : lastEventTimeMs,
    },
    detection: { outcome, score },
  };
}
