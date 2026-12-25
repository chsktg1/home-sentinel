#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { encodePng } from './codecs.js';
import { loadConfig, type Config } from './config.js';
import { UserError, errorMessage } from './errors.js';
import { runPipeline } from './pipeline.js';
import { planRetention } from './retention.js';
import { createDashboard, startServer } from './server.js';
import { openInput, openWebcam, type Source } from './sources.js';
import { HEARTBEAT_MS, writeStatus, type WatchStatus } from './status.js';
import { EventStore, type MotionEvent } from './store.js';
import { syntheticFrames } from './synthetic.js';

const HELP = `home-sentinel: local motion events from a USB webcam (prototype)

Usage: node dist/src/cli.js <command> [options]

  ingest-test                 Run generated frames through detection and storage
    --export-frames <dir>       Also write the generated frames as PNG files
  watch                       Watch the webcam until Ctrl+C
    --input <file or folder>    Read a video file or a folder of frames instead
  events list                 List recorded events, newest first
    --limit <n>                 How many to show (default 20)
    --json                      Print JSON
  cleanup                     Show what the retention policy would delete
    --dry-run                   The default; deletes nothing
    --apply                     Really delete
  serve                       Start the dashboard on localhost
    --port <n>                  Override server.port

Options for every command:
  --config <file>             Default: ./home-sentinel.config.json if it exists
  --data-dir <dir>            Override dataDir
  --help`;

const HOUR_MS = 3_600_000;

type Options = NonNullable<ParseArgsConfig['options']>;

function parse(args: string[], extra: Options = {}) {
  try {
    const options: Options = { config: { type: 'string' }, 'data-dir': { type: 'string' }, ...extra };
    const { values } = parseArgs({ args, options, allowPositionals: false });
    const text = (name: string) => values[name] as string | undefined;
    const flag = (name: string) => values[name] === true;
    const config = loadConfig({ file: text('config'), dataDir: text('data-dir'), port: text('port') });
    return { text, flag, config };
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError(`${errorMessage(error)}\nRun with --help to see the options.`, 2);
  }
}

const percent = (score: number) => `${(score * 100).toFixed(1)}%`;
const megabytes = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;

function describe(event: MotionEvent): string {
  const at = `${(event.sourceOffsetMs / 1000).toFixed(1)}s`;
  return `${event.timestamp}  ${percent(event.score).padStart(6)}  ${event.source} @ ${at}  ${event.id}`;
}

const logEvent = (event: MotionEvent) => console.log(`Motion  ${describe(event)}`);

/** Aborts on the first Ctrl+C or `systemctl stop`. */
function shutdownSignal(): AbortSignal {
  const controller = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM'] as const) {
    process.once(name, () => controller.abort());
  }
  return controller.signal;
}

async function applyRetention(store: EventStore, config: Config): Promise<number> {
  const plan = planRetention(store.sizes(), config.retention, Date.now());
  await store.remove(new Set(plan.remove.map(({ id }) => id)));
  return plan.remove.length;
}

async function ingestTest(args: string[]): Promise<void> {
  const { text, config } = parse(args, { 'export-frames': { type: 'string' } });
  const exportDir = text('export-frames');
  if (exportDir !== undefined) {
    mkdirSync(exportDir, { recursive: true });
    let index = 0;
    for await (const { image } of syntheticFrames()) {
      const name = `frame-${String(index++).padStart(3, '0')}.png`;
      writeFileSync(path.join(exportDir, name), encodePng(image));
    }
    console.log(`Wrote ${index} frames to ${exportDir}`);
  }
  const store = new EventStore(config.dataDir);
  const source: Source = { kind: 'synthetic', frames: syntheticFrames() };
  const result = await runPipeline({ source, store, motion: config.motion, hooks: [logEvent] });
  console.log(
    `${result.frames} synthetic frames, ${result.events.length} events recorded, ` +
      `${result.suppressedByCooldown} motion frames held back by cooldown. Data: ${config.dataDir}`,
  );
  if (result.events.length === 0) {
    throw new UserError('Expected motion but found none. Check the motion settings in your config.');
  }
}

async function watch(args: string[]): Promise<void> {
  const { text, config } = parse(args, { input: { type: 'string' } });
  const signal = shutdownSignal();
  const store = new EventStore(config.dataDir);
  const input = text('input');
  const source = input === undefined ? openWebcam(config, signal) : openInput(input, config, signal);

  const now = () => new Date().toISOString();
  const status: WatchStatus = {
    state: 'running', source: source.kind, startedAt: now(), updatedAt: now(),
    lastFrameAt: null, frames: 0, events: 0,
  };
  const save = () => writeStatus(config.dataDir, { ...status, updatedAt: now() });
  const warn = (what: string) => (error: unknown) =>
    console.error(`${what} failed: ${errorMessage(error)}`);
  save();
  const timers = [
    setInterval(() => {
      try {
        save();
      } catch (error) {
        warn('Status update')(error);
      }
    }, HEARTBEAT_MS),
  ];
  if (config.retention.enforceWhileWatching) {
    const enforce = () => {
      applyRetention(store, config).then((count) => {
        if (count > 0) console.log(`Retention: deleted ${count} old events`);
      }, warn('Retention'));
    };
    enforce();
    timers.push(setInterval(enforce, HOUR_MS));
  }

  console.log(`Watching ${input ?? config.webcam.device}. Data: ${config.dataDir}. Ctrl+C to stop.`);
  try {
    const result = await runPipeline({
      source,
      store,
      motion: config.motion,
      hooks: [logEvent],
      onFrame: (outcome) => {
        status.frames++;
        status.lastFrameAt = now();
        if (outcome === 'event') status.events++;
      },
      onHookError: warn('Event hook'),
    });
    status.state = 'stopped';
    console.log(
      `Done: ${result.frames} frames, ${result.events.length} events, ` +
        `${result.suppressedByCooldown} motion frames held back by cooldown`,
    );
  } catch (error) {
    status.state = 'failed';
    status.error = errorMessage(error);
    throw error;
  } finally {
    timers.forEach(clearInterval);
    try {
      save();
    } catch (error) {
      warn('Status update')(error);
    }
  }
}

function eventsList(args: string[]): void {
  const { text, flag, config } = parse(args, { limit: { type: 'string' }, json: { type: 'boolean' } });
  const limit = Number(text('limit') ?? 20);
  if (!Number.isInteger(limit) || limit < 1) throw new UserError('--limit must be a whole number above 0', 2);
  const all = new EventStore(config.dataDir).list();
  const shown = all.slice(0, limit);
  if (flag('json')) {
    console.log(JSON.stringify(shown, null, 2));
    return;
  }
  shown.forEach((event) => console.log(describe(event)));
  console.log(all.length === 0 ? `No events in ${config.dataDir}` : `Showing ${shown.length} of ${all.length}`);
}

async function cleanup(args: string[]): Promise<void> {
  const { flag, config } = parse(args, { 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' } });
  if (flag('dry-run') && flag('apply')) throw new UserError('Use either --dry-run or --apply, not both', 2);
  const { maxDays, maxGB } = config.retention;
  const store = new EventStore(config.dataDir);
  const plan = planRetention(store.sizes(), config.retention, Date.now());
  const apply = flag('apply');

  console.log(`Policy: at most ${maxDays} days and ${maxGB} GB. Data: ${config.dataDir}`);
  for (const { id, bytes, reason } of plan.remove) {
    const why = reason === 'age' ? `older than ${maxDays} days` : `over ${maxGB} GB`;
    console.log(`${apply ? 'Deleting' : 'Would delete'} ${id}  ${megabytes(bytes)}  ${why}`);
  }
  if (apply) await store.remove(new Set(plan.remove.map(({ id }) => id)));
  console.log(
    `${apply ? 'Deleted' : 'Dry run: would delete'} ${plan.remove.length} events and keep ${plan.keepCount} ` +
      `(${megabytes(plan.bytesBefore)} -> ${megabytes(plan.bytesAfter)}).` +
      (!apply && plan.remove.length > 0 ? ' Nothing was deleted. Use --apply to delete.' : ''),
  );
}

async function serve(args: string[]): Promise<void> {
  const { config } = parse(args, { port: { type: 'string' } });
  const signal = shutdownSignal();
  const server = createDashboard(config, new EventStore(config.dataDir));
  const url = await startServer(server, config);
  console.log(`Dashboard: ${url}  Health: ${url}/health  Data: ${config.dataDir}`);
  signal.addEventListener('abort', () => {
    server.close();
    server.closeAllConnections();
  });
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command === undefined || argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    if (command === undefined) process.exitCode = 2;
    return;
  }
  switch (command) {
    case 'ingest-test': return ingestTest(rest);
    case 'watch': return watch(rest);
    case 'cleanup': return cleanup(rest);
    case 'serve': return serve(rest);
    case 'events':
      if (rest[0] === 'list') return eventsList(rest.slice(1));
      throw new UserError('Usage: events list [--limit <n>] [--json]', 2);
    default:
      throw new UserError(`Unknown command "${command}". Run with --help to see the commands.`, 2);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof UserError ? `Error: ${error.message}` : error);
  process.exitCode = error instanceof UserError ? error.exitCode : 1;
});
