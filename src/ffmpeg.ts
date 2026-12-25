/** Runs ffmpeg and turns its output into fixed-size RGB images. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { UserError, errorCode } from './errors.js';
import type { Image } from './image.js';

export interface FfmpegOptions {
  ffmpegPath: string;
  /** Everything that describes the input, up to and including `-i <input>`. */
  inputArgs: string[];
  width: number;
  height: number;
  /** Resample to this rate. Leave out to keep the frames as they are. */
  fps?: number;
  /** Give up if no data arrives for this long. */
  stallTimeoutMs?: number;
  signal?: AbortSignal;
}

const STDERR_LIMIT = 4000;

export function buildArgs(options: FfmpegOptions): string[] {
  const { width: w, height: h, fps } = options;
  const filters = [
    ...(fps === undefined ? [] : [`fps=${fps}`]),
    // Fit inside the frame and pad, rather than stretching the picture.
    `scale=${w}:${h}:force_original_aspect_ratio=decrease`,
    `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`,
  ];
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    ...options.inputArgs,
    '-map', '0:v:0', '-vf', filters.join(','),
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ];
}

export async function* ffmpegImages(options: FfmpegOptions): AsyncGenerator<Image> {
  const { ffmpegPath, width, height, stallTimeoutMs, signal } = options;
  if (signal?.aborted) return;

  const child = spawn(ffmpegPath, buildArgs(options), { stdio: ['ignore', 'pipe', 'pipe'] });
  let spawnError: Error | null = null;
  let stderr = '';
  let stalled = false;
  child.on('error', (error) => { spawnError = error; });
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr = (stderr + text).slice(-STDERR_LIMIT);
  });
  const closed = once(child, 'close').catch(() => undefined);

  let forceKill: NodeJS.Timeout | undefined;
  const stop = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    // A driver stuck on a dead USB device can ignore SIGTERM.
    forceKill ??= setTimeout(() => child.kill('SIGKILL'), 3000);
  };
  signal?.addEventListener('abort', stop, { once: true });

  let watchdog: NodeJS.Timeout | undefined;
  const armWatchdog = () => {
    clearTimeout(watchdog);
    if (stallTimeoutMs === undefined) return;
    watchdog = setTimeout(() => { stalled = true; stop(); }, stallTimeoutMs);
  };

  const frameBytes = width * height * 3;
  let frame = new Uint8Array(frameBytes);
  let filled = 0;
  try {
    armWatchdog();
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      clearTimeout(watchdog);
      for (let offset = 0; offset < chunk.length; ) {
        const take = Math.min(chunk.length - offset, frameBytes - filled);
        frame.set(chunk.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === frameBytes) {
          yield { width, height, channels: 3, data: frame };
          if (signal?.aborted) return;
          frame = new Uint8Array(frameBytes);
          filled = 0;
        }
      }
      armWatchdog();
    }
    await closed;
  } finally {
    clearTimeout(watchdog);
    signal?.removeEventListener('abort', stop);
    stop();
    await closed;
    clearTimeout(forceKill);
  }

  if (signal?.aborted) return;
  if (spawnError) {
    if (errorCode(spawnError) === 'ENOENT') {
      throw new UserError(
        `ffmpeg was not found (tried "${ffmpegPath}"). Install it (Debian/Ubuntu: sudo apt install ffmpeg) ` +
          'or set capture.ffmpegPath. Folders of PNG, PGM or PPM frames work without ffmpeg.',
      );
    }
    throw new UserError(`Could not start ffmpeg: ${(spawnError as Error).message}`);
  }
  if (stalled) {
    throw new UserError(`No frames arrived for ${stallTimeoutMs! / 1000} seconds; the input has stalled`);
  }
  if (child.exitCode !== 0) {
    const reason = stderr.trim() || `exit code ${child.exitCode ?? child.signalCode}`;
    throw new UserError(`ffmpeg failed: ${reason}`);
  }
}
