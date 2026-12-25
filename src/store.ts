/**
 * Event store: events.jsonl plus PNG frames, all inside the data directory.
 *
 * `watch` appends while `cleanup` may be rewriting the file from another process,
 * so both take a short-lived lock. Reads need no lock because rewrites are atomic.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync,
  renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { encodePng } from './codecs.js';
import { UserError, errorCode } from './errors.js';
import type { Image, SourceKind } from './image.js';
import type { StoredItem } from './retention.js';

export interface EventFrame {
  role: 'trigger' | 'previous';
  /** Relative to the data directory, so the SSD can be mounted anywhere. */
  path: string;
}

export interface MotionEvent {
  id: string;
  /** When the event was recorded (wall clock, UTC). */
  timestamp: string;
  source: SourceKind;
  /** Position within the video, folder or webcam session. */
  sourceOffsetMs: number;
  /** Fraction of the frame that changed, 0-1. */
  score: number;
  frames: EventFrame[];
}

export interface NewEvent {
  timestamp: Date;
  source: SourceKind;
  sourceOffsetMs: number;
  score: number;
  trigger: Image;
  previous: Image | null;
}

const LOCK_TIMEOUT_MS = 10_000;
/** Locks are held for milliseconds, so one this old was left by a crash. */
const LOCK_STALE_MS = 30_000;

function parseEvent(line: string): MotionEvent | null {
  try {
    const event = JSON.parse(line) as Partial<MotionEvent> | null;
    const valid =
      typeof event?.id === 'string' &&
      typeof event.timestamp === 'string' &&
      !Number.isNaN(Date.parse(event.timestamp)) &&
      typeof event.score === 'number' &&
      Array.isArray(event.frames) &&
      event.frames.every((frame) => typeof frame?.path === 'string');
    return valid ? (event as MotionEvent) : null;
  } catch {
    return null; // Half-written line after a power cut.
  }
}

export class EventStore {
  private readonly indexPath: string;
  private readonly lockPath: string;
  private cache: { key: string; events: MotionEvent[] } | null = null;

  constructor(readonly dataDir: string) {
    this.indexPath = path.join(dataDir, 'events.jsonl');
    this.lockPath = path.join(dataDir, 'events.lock');
  }

  /** All events, newest first. A store that does not exist yet is empty. */
  list(): readonly MotionEvent[] {
    let key: string;
    let text: string;
    try {
      const { ino, size, mtimeMs } = statSync(this.indexPath);
      key = `${ino}:${size}:${mtimeMs}`;
      if (this.cache?.key === key) return this.cache.events;
      text = readFileSync(this.indexPath, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    }
    const events = text
      .split('\n')
      .map(parseEvent)
      .filter((event) => event !== null)
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    this.cache = { key, events };
    return events;
  }

  /** Save the frames first, then the index line, so the index never points at nothing. */
  async record(input: NewEvent): Promise<MotionEvent> {
    const timestamp = input.timestamp.toISOString();
    const id = `${timestamp.replace(/[-:.]/g, '')}-${randomBytes(3).toString('hex')}`;
    const folder = `frames/${timestamp.slice(0, 10)}`;
    mkdirSync(path.join(this.dataDir, folder), { recursive: true, mode: 0o700 });

    const frames: EventFrame[] = [];
    try {
      for (const role of ['trigger', 'previous'] as const) {
        const image = input[role];
        if (!image) continue;
        const frame = { role, path: `${folder}/${id}-${role}.png` };
        frames.push(frame);
        writeFileSync(path.join(this.dataDir, frame.path), encodePng(image), { mode: 0o600 });
      }
      const event: MotionEvent = {
        id,
        timestamp,
        source: input.source,
        sourceOffsetMs: Math.round(input.sourceOffsetMs),
        score: Number(input.score.toFixed(5)),
        frames,
      };
      await this.withLock(() => this.append(JSON.stringify(event)));
      return event;
    } catch (error) {
      for (const frame of frames) rmSync(path.join(this.dataDir, frame.path), { force: true });
      throw error;
    }
  }

  /** Every event with the space its frames use on disk. */
  sizes(): StoredItem[] {
    return this.list().map((event) => {
      let bytes = 0;
      for (const frame of event.frames) {
        const file = this.resolveFrame(frame);
        if (file) bytes += statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      }
      return { id: event.id, timestamp: event.timestamp, bytes };
    });
  }

  /** Delete frames first: if interrupted, the next cleanup still knows about them. */
  async remove(ids: ReadonlySet<string>): Promise<void> {
    if (ids.size === 0) return;
    for (const event of this.list()) {
      if (!ids.has(event.id)) continue;
      for (const frame of event.frames) {
        const file = this.resolveFrame(frame);
        if (file) rmSync(file, { force: true });
      }
    }
    await this.withLock(() => {
      const kept = this.list().filter((event) => !ids.has(event.id)).reverse();
      const temporary = `${this.indexPath}.tmp`;
      const text = kept.map((event) => `${JSON.stringify(event)}\n`).join('');
      writeFileSync(temporary, text, { mode: 0o600, flush: true });
      renameSync(temporary, this.indexPath);
    });
  }

  /** Absolute path of a frame, or null if a damaged index points outside frames/. */
  resolveFrame(frame: EventFrame): string | null {
    const root = path.resolve(this.dataDir, 'frames') + path.sep;
    const file = path.resolve(this.dataDir, frame.path);
    return file.startsWith(root) && file.endsWith('.png') ? file : null;
  }

  private append(line: string): void {
    const fd = openSync(this.indexPath, 'a+', 0o600);
    try {
      const { size } = fstatSync(fd);
      const last = Buffer.alloc(1);
      if (size > 0) readSync(fd, last, 0, 1, size - 1);
      // Start a fresh line if a crash left the last one unfinished.
      const prefix = size > 0 && last[0] !== 0x0a ? '\n' : '';
      writeSync(fd, `${prefix}${line}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private async withLock(action: () => void): Promise<void> {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        closeSync(openSync(this.lockPath, 'wx', 0o600));
        break;
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
      }
      const lock = statSync(this.lockPath, { throwIfNoEntry: false });
      if (lock && Math.abs(Date.now() - lock.mtimeMs) > LOCK_STALE_MS) {
        rmSync(this.lockPath, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new UserError(`The event store is locked by another process (${this.lockPath})`);
      }
      await sleep(20);
    }
    try {
      action();
    } finally {
      rmSync(this.lockPath, { force: true });
    }
  }
}
