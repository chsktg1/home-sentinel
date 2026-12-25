/** A generated scene for tests and `ingest-test`: a noisy room and a moving box. */
import type { Frame, Image } from './image.js';

export const SYNTHETIC_FPS = 2;
export const SYNTHETIC_FRAMES = 40;

/** Small deterministic generator, so every run sees identical noise. */
function noise(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

export interface SceneOptions {
  width?: number;
  height?: number;
  /** Left edge of the box, or leave out for an empty room. */
  boxX?: number;
  seed?: number;
}

export function syntheticImage({ width = 320, height = 180, boxX, seed = 1 }: SceneOptions = {}): Image {
  const random = noise(seed);
  const data = new Uint8Array(width * height * 3);
  const boxWidth = Math.round(width * 0.14);
  const boxTop = Math.round(height * 0.35);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inBox = boxX !== undefined && x >= boxX && x < boxX + boxWidth && y >= boxTop;
      const floor = y > height * 0.8;
      const base = inBox ? [222, 160, 84] : floor ? [92, 84, 78] : [58, 72, 84];
      const jitter = Math.floor(random() * 7) - 3;
      const at = (y * width + x) * 3;
      for (let c = 0; c < 3; c++) data[at + c] = base[c]! + jitter;
    }
  }
  return { width, height, channels: 3, data };
}

/** 20 seconds at 2 fps. The box crosses the room at 5 s and again at 15 s. */
export async function* syntheticFrames(): AsyncGenerator<Frame> {
  for (let i = 0; i < SYNTHETIC_FRAMES; i++) {
    const step = i >= 10 && i < 15 ? i - 10 : i >= 30 && i < 35 ? i - 30 : undefined;
    const boxX = step === undefined ? undefined : 20 + step * 55;
    yield { image: syntheticImage({ boxX, seed: i + 1 }), timeMs: (i * 1000) / SYNTHETIC_FPS };
  }
}
