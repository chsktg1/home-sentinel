import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { get, type IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaults, loadConfig, parseConfig } from '../src/config.js';
import { createDashboard, startServer } from '../src/server.js';
import { writeStatus } from '../src/status.js';
import { EventStore } from '../src/store.js';
import { addEvent, temporaryDir } from './helpers.js';

const DAY = 86_400_000;
const root = fileURLToPath(new URL('../../', import.meta.url));

/** Runs the real CLI with an empty PATH, so ffmpeg can never be found. */
function cli(cwd: string, ...args: string[]) {
  const command = [path.join(root, 'dist/src/cli.js'), ...args];
  const result = spawnSync(process.execPath, command, { cwd, encoding: 'utf8', env: { PATH: '' } });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

function snapshot(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry): [string, string] => {
      const file = path.join(entry.parentPath, entry.name);
      return [file, readFileSync(file, 'base64')];
    })
    .sort();
}

test('the sample config matches the built-in defaults', () => {
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'config.example.json'), 'utf8')), defaults);
});

test('config mistakes are rejected by name', (t) => {
  assert.throws(() => parseConfig({ motion: { treshold: 1 } }), /unknown option "motion.treshold"/);
  assert.throws(() => parseConfig({ motion: { minChangedRatio: 2 } }), /motion.minChangedRatio/);
  assert.throws(() => parseConfig({ server: { port: '80' } }), /server.port must be a number/);
  assert.throws(() => parseConfig({ retention: { maxGB: 0 } }), /retention.maxGB/);
  const dir = temporaryDir(t);
  writeFileSync(path.join(dir, 'c.json'), '{"dataDir":"events"}');
  assert.equal(loadConfig({ file: path.join(dir, 'c.json') }).dataDir, path.join(dir, 'events'));
});

test('CLI: ingest-test records two events that events list shows', (t) => {
  const dir = temporaryDir(t);
  const ingest = cli(dir, 'ingest-test', '--export-frames', 'frames-in');
  assert.equal(ingest.code, 0, ingest.err);
  assert.match(ingest.out, /40 synthetic frames, 2 events recorded/);
  const listed = JSON.parse(cli(dir, 'events', 'list', '--json').out) as { sourceOffsetMs: number }[];
  assert.deepEqual(listed.map((event) => event.sourceOffsetMs).sort((a, b) => a - b), [5000, 15_000]);

  const replay = cli(dir, 'watch', '--input', 'frames-in', '--data-dir', 'replay');
  assert.equal(replay.code, 0, replay.err);
  assert.match(replay.out, /40 frames, 2 events/);
});

test('CLI: cleanup is a dry run unless --apply is given', async (t) => {
  const dir = temporaryDir(t);
  const store = new EventStore(path.join(dir, 'data'));
  const old = await addEvent(store, new Date(Date.now() - 20 * DAY));
  const recent = await addEvent(store, new Date());
  const before = snapshot(dir);

  for (const args of [['cleanup'], ['cleanup', '--dry-run']]) {
    const dry = cli(dir, ...args);
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, new RegExp(`Would delete ${old.id}`));
    assert.match(dry.out, /would delete 1 events and keep 1/);
    assert.deepEqual(snapshot(dir), before);
  }
  assert.equal(cli(dir, 'cleanup', '--dry-run', '--apply').code, 2);
  assert.deepEqual(snapshot(dir), before);

  assert.equal(cli(dir, 'cleanup', '--apply').code, 0);
  assert.deepEqual(store.list(), [recent]);
});

test('CLI: failures use a short message and a non-zero exit code', (t) => {
  const dir = temporaryDir(t);
  writeFileSync(path.join(dir, 'clip.mp4'), '');
  const video = cli(dir, 'watch', '--input', 'clip.mp4');
  assert.equal(video.code, 1);
  assert.match(video.err, /^Error: ffmpeg was not found/);
  assert.doesNotMatch(video.err, /\n\s+at /);
  assert.equal(cli(dir, 'nonsense').code, 2);
  assert.equal(cli(dir, 'watch', '--nonsense').code, 2);
});

interface Reply { status: number; headers: IncomingHttpHeaders; body: Buffer }

function request(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    get(url, { headers, method, agent: false }, async (res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of res) chunks.push(chunk as Buffer);
      resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) });
    }).on('error', reject).end();
  });
}

test('dashboard serves events, frames and health, and refuses everything else', async (t) => {
  const dataDir = temporaryDir(t);
  const store = new EventStore(dataDir);
  const event = await addEvent(store, new Date());
  const config = { ...parseConfig({ server: { port: 0, allowedHosts: ['mini.example.ts.net'] } }), dataDir };
  const server = createDashboard(config, store);
  const base = await startServer(server, config);
  t.after(() => { server.close(); });
  assert.match(base, /^http:\/\/127\.0\.0\.1:/);

  const page = await request(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);

  const list = JSON.parse((await request(`${base}/api/events`)).body.toString());
  assert.equal(list.total, 1);
  assert.equal(list.events[0].score, 0.25);
  const frame = await request(base + list.events[0].frames[0].url);
  assert.equal(frame.headers['content-type'], 'image/png');
  assert.deepEqual(frame.body, readFileSync(path.join(dataDir, event.frames[0]!.path)));

  const health = async () => JSON.parse((await request(`${base}/health`)).body.toString());
  assert.deepEqual([(await health()).status, (await health()).watcher.state], ['ok', 'never-started']);
  writeStatus(dataDir, {
    state: 'running', source: 'webcam', startedAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(), lastFrameAt: null, frames: 0, events: 0,
  });
  assert.equal((await health()).watcher.state, 'not-responding');

  const status = async (...args: Parameters<typeof request>) => (await request(...args)).status;
  assert.equal(await status(`${base}/api/events`, { host: 'evil.example' }), 403);
  assert.equal(await status(`${base}/api/events`, { host: 'mini.example.ts.net' }), 200);
  assert.equal(await status(`${base}/api/events`, {}, 'DELETE'), 405);
  assert.equal(await status(`${base}/api/events?limit=x`), 400);
  assert.equal(await status(`${base}/api/events/..%2f..%2fevents/trigger.png`), 404);
  assert.equal(await status(`${base}/events.jsonl`), 404);
});

test('the dashboard refuses to listen beyond this machine by default', async (t) => {
  const config = { ...parseConfig({ server: { host: '0.0.0.0', port: 0 } }), dataDir: temporaryDir(t) };
  const server = createDashboard(config, new EventStore(config.dataDir));
  await assert.rejects(startServer(server, config), /Refusing to listen/);
  assert.equal(server.listening, false);
});
