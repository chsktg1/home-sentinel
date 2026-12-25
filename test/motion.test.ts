import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Image } from '../src/image.js';
import { detect, initialState, toGrid, type MotionConfig, type Outcome } from '../src/motion.js';
import { syntheticImage } from '../src/synthetic.js';

const config: MotionConfig = {
  pixelThreshold: 25, minChangedRatio: 0.01, cooldownSeconds: 10, blockSize: 4,
};

function outcomes(frames: [Image, number][], settings = config): Outcome[] {
  let state = initialState;
  return frames.map(([image, timeMs]) => {
    const step = detect(state, image, timeMs, settings);
    state = step.state;
    return step.detection.outcome;
  });
}

const flat = (value: number, width = 40, height = 40): Image => ({
  width, height, channels: 1, data: new Uint8Array(width * height).fill(value),
});

function withSquare(size: number): Image {
  const image = flat(0);
  for (let y = 0; y < size; y++) image.data.fill(255, y * 40, y * 40 + size);
  return image;
}

test('no motion: sensor noise alone never triggers', () => {
  const frames = Array.from({ length: 20 }, (_, i): [Image, number] => [
    syntheticImage({ seed: i + 1 }), i * 1000,
  ]);
  assert.deepEqual(outcomes(frames), ['baseline', ...Array(19).fill('still')]);
});

test('clear motion: an object entering triggers, with the exact changed area as score', () => {
  assert.deepEqual(outcomes([[syntheticImage(), 0], [syntheticImage({ boxX: 100, seed: 2 }), 1000]]), [
    'baseline', 'event',
  ]);
  const { state } = detect(initialState, flat(0), 0, config);
  const { detection } = detect(state, withSquare(20), 1000, config);
  assert.deepEqual(detection, { outcome: 'event', score: 0.25 });
});

test('cooldown: holds back events until it has fully passed', () => {
  const frames = [0, 1000, 2000, 10_999, 11_000, 12_000].map((timeMs, i): [Image, number] => [
    flat(i % 2 ? 255 : 0), timeMs,
  ]);
  assert.deepEqual(outcomes(frames), ['baseline', 'event', 'cooldown', 'cooldown', 'event', 'cooldown']);
  assert.deepEqual(outcomes(frames.slice(0, 3), { ...config, cooldownSeconds: 0 }), [
    'baseline', 'event', 'event',
  ]);
});

test('pixelThreshold and minChangedRatio are inclusive limits', () => {
  assert.deepEqual(outcomes([[flat(0), 0], [flat(24), 1]]), ['baseline', 'still']);
  assert.deepEqual(outcomes([[flat(0), 0], [flat(25), 1]]), ['baseline', 'event']);
  const square: [Image, number][] = [[flat(0), 0], [withSquare(20), 1]];
  assert.deepEqual(outcomes(square, { ...config, minChangedRatio: 0.25 }), ['baseline', 'event']);
  assert.deepEqual(outcomes(square, { ...config, minChangedRatio: 0.26 }), ['baseline', 'still']);
});

test('a resolution change sets a new baseline', () => {
  assert.deepEqual(outcomes([[flat(0), 0], [flat(255, 80, 80), 1]]), ['baseline', 'baseline']);
});

test('blocks at the edge average only the pixels they contain', () => {
  const grid = toGrid(flat(200, 5, 5), 4);
  assert.deepEqual([grid.columns, grid.rows, [...grid.values]], [2, 2, [200, 200, 200, 200]]);
});
