import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { Frame, Image } from '../src/image.js';
import type { Source } from '../src/sources.js';
import type { EventStore, MotionEvent } from '../src/store.js';
import { syntheticImage } from '../src/synthetic.js';

export function temporaryDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'home-sentinel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function sourceOf(images: Image[], stepMs = 1000): Source {
  async function* frames(): AsyncGenerator<Frame> {
    for (const [i, image] of images.entries()) yield { image, timeMs: i * stepMs };
  }
  return { kind: 'synthetic', frames: frames() };
}

export function addEvent(store: EventStore, timestamp: Date): Promise<MotionEvent> {
  const image = syntheticImage({ width: 64, height: 36, boxX: 10 });
  return store.record({
    timestamp, source: 'synthetic', sourceOffsetMs: 0, score: 0.25, trigger: image, previous: image,
  });
}
