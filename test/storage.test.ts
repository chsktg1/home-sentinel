import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { decodePng } from '../src/codecs.js';
import { runPipeline } from '../src/pipeline.js';
import { planRetention } from '../src/retention.js';
import { EventStore } from '../src/store.js';
import { syntheticImage } from '../src/synthetic.js';
import { defaults } from '../src/config.js';
import { addEvent, sourceOf, temporaryDir } from './helpers.js';

const DAY = 86_400_000;

test('motion saves the metadata, the trigger frame and the frame before it', async (t) => {
  const store = new EventStore(temporaryDir(t));
  const before = syntheticImage();
  const trigger = syntheticImage({ boxX: 100, seed: 2 });
  const errors: unknown[] = [];
  const result = await runPipeline({
    source: sourceOf([before, trigger]),
    store,
    motion: defaults.motion,
    hooks: [() => { throw new Error('broken hook'); }],
    onHookError: (error) => errors.push(error),
  });
  assert.equal(result.events.length, 1);
  assert.equal(errors.length, 1);

  const [event] = new EventStore(store.dataDir).list();
  assert.ok(event);
  assert.deepEqual(event, result.events[0]);
  assert.equal(event.sourceOffsetMs, 1000);
  assert.ok(event.score > 0.05);
  const saved = event.frames.map((frame) => decodePng(readFileSync(path.join(store.dataDir, frame.path))));
  assert.deepEqual(event.frames.map(({ role }) => role), ['trigger', 'previous']);
  assert.deepEqual(saved, [trigger, before]);
});

test('no motion writes nothing', async (t) => {
  const store = new EventStore(temporaryDir(t));
  const still = [1, 2, 3].map((seed) => syntheticImage({ seed }));
  await runPipeline({ source: sourceOf(still), store, motion: defaults.motion });
  assert.deepEqual(readdirSync(store.dataDir), []);
});

test('retention removes by age first, then the oldest until the size fits', () => {
  const now = Date.parse('2026-01-31T00:00:00Z');
  const item = (id: string, days: number) => ({
    id, bytes: 400_000_000, timestamp: new Date(now - days * DAY).toISOString(),
  });
  const items = [item('new', 1), item('mid', 2), item('old', 3), item('ancient', 20)];
  const plan = planRetention(items, { maxDays: 14, maxGB: 1 }, now);
  assert.deepEqual(plan.remove.map(({ id, reason }) => [id, reason]), [['ancient', 'age'], ['old', 'size']]);
  assert.deepEqual([plan.keepCount, plan.bytesBefore, plan.bytesAfter], [2, 1.6e9, 0.8e9]);
});

test('remove deletes only the chosen events and their frames', async (t) => {
  const store = new EventStore(temporaryDir(t));
  const old = await addEvent(store, new Date(Date.now() - 20 * DAY));
  const recent = await addEvent(store, new Date());
  await store.remove(new Set([old.id]));
  assert.deepEqual(store.list(), [recent]);
  const exists = (event: typeof old) => event.frames.map((f) => existsSync(path.join(store.dataDir, f.path)));
  assert.deepEqual([exists(old), exists(recent)], [[false, false], [true, true]]);
});

test('a line cut short by a power loss does not hide other events', async (t) => {
  const store = new EventStore(temporaryDir(t));
  const first = await addEvent(store, new Date(1000));
  appendFileSync(path.join(store.dataDir, 'events.jsonl'), '{"id":"half');
  const second = await addEvent(store, new Date(2000));
  assert.deepEqual(store.list(), [second, first]);
});

test('a lock left by a crash is cleared', async (t) => {
  const store = new EventStore(temporaryDir(t));
  const lock = path.join(store.dataDir, 'events.lock');
  writeFileSync(lock, '');
  utimesSync(lock, new Date(0), new Date(0));
  await addEvent(store, new Date());
  assert.equal(store.list().length, 1);
  assert.equal(existsSync(lock), false);
});

test('writes from two stores at once are all kept', async (t) => {
  const dir = temporaryDir(t);
  const [a, b] = [new EventStore(dir), new EventStore(dir)];
  const old = await addEvent(a, new Date(0));
  await Promise.all([
    ...Array.from({ length: 10 }, () => addEvent(a, new Date())),
    b.remove(new Set([old.id])),
    ...Array.from({ length: 10 }, () => addEvent(b, new Date())),
  ]);
  assert.equal(new EventStore(dir).list().length, 20);
});

test('a damaged index cannot delete or serve files outside frames/', async (t) => {
  const store = new EventStore(temporaryDir(t));
  const victim = path.join(store.dataDir, 'keep.png');
  writeFileSync(victim, 'x');
  const event = {
    id: 'bad', timestamp: new Date(0).toISOString(), source: 'webcam', sourceOffsetMs: 0, score: 1,
    frames: [{ role: 'trigger', path: 'frames/../keep.png' }],
  };
  writeFileSync(path.join(store.dataDir, 'events.jsonl'), `${JSON.stringify(event)}\n`);
  await store.remove(new Set(['bad']));
  assert.deepEqual([store.list().length, existsSync(victim)], [0, true]);
});
