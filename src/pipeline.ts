/** Connects a frame source to the detector and the store. */
import type { Image } from './image.js';
import { detect, initialState, type MotionConfig, type Outcome } from './motion.js';
import type { Source } from './sources.js';
import type { EventStore, MotionEvent } from './store.js';

/**
 * Extension point. Called after an event is safely on disk. A person or package
 * detector, or a notifier, would go here. None is included, and nothing in this
 * app sends data off the machine.
 */
export type EventHook = (event: MotionEvent, trigger: Image) => void | Promise<void>;

export interface PipelineOptions {
  source: Source;
  store: EventStore;
  motion: MotionConfig;
  hooks?: EventHook[];
  onFrame?: (outcome: Outcome) => void;
  onHookError?: (error: unknown) => void;
}

export interface PipelineResult {
  frames: number;
  events: MotionEvent[];
  suppressedByCooldown: number;
}

export async function runPipeline(options: PipelineOptions): Promise<PipelineResult> {
  const { source, store, motion, hooks = [], onFrame, onHookError } = options;
  const result: PipelineResult = { frames: 0, events: [], suppressedByCooldown: 0 };
  let state = initialState;
  let previous: Image | null = null;

  for await (const { image, timeMs } of source.frames) {
    const step = detect(state, image, timeMs, motion);
    state = step.state;
    result.frames++;
    const { outcome, score } = step.detection;
    if (outcome === 'cooldown') result.suppressedByCooldown++;
    if (outcome === 'event') {
      const event = await store.record({
        timestamp: new Date(),
        source: source.kind,
        sourceOffsetMs: timeMs,
        score,
        trigger: image,
        previous,
      });
      result.events.push(event);
      for (const hook of hooks) {
        try {
          await hook(event, image);
        } catch (error) {
          onHookError?.(error); // A broken add-on must not stop recording.
        }
      }
    }
    onFrame?.(outcome);
    previous = image;
  }
  return result;
}
