/** Frame sources. Each one yields frames in order, with their position in time. */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { UnsupportedImageError, decodePng, decodePnm } from './codecs.js';
import type { Config } from './config.js';
import { UserError, errorMessage } from './errors.js';
import { ffmpegImages } from './ffmpeg.js';
import type { Frame, Image, SourceKind } from './image.js';

export interface Source {
  kind: SourceKind;
  frames: AsyncIterable<Frame>;
}

const IMAGE_FILE = /\.(png|pgm|ppm|jpe?g|bmp|webp)$/i;

export function openInput(input: string, config: Config, signal?: AbortSignal): Source {
  const file = path.resolve(input);
  const info = statSync(file, { throwIfNoEntry: false });
  if (!info) throw new UserError(`Input not found: ${input}`);
  return info.isDirectory()
    ? { kind: 'folder', frames: folderFrames(file, config, signal) }
    : { kind: 'video', frames: videoFrames(file, config, signal) };
}

async function* videoFrames(file: string, config: Config, signal?: AbortSignal): AsyncGenerator<Frame> {
  const { ffmpegPath, width, height, fps } = config.capture;
  // The file: prefix stops ffmpeg from reading a name such as "a:b.mp4" as a protocol.
  const inputArgs = ['-i', `file:${file}`];
  let index = 0;
  for await (const image of ffmpegImages({ ffmpegPath, inputArgs, width, height, fps, signal })) {
    yield { image, timeMs: (index++ * 1000) / fps };
  }
  if (index === 0 && !signal?.aborted) throw new UserError(`No video frames found in ${file}`);
}

/** Frames in natural name order (frame2 before frame10), spaced at capture.fps. */
async function* folderFrames(dir: string, config: Config, signal?: AbortSignal): AsyncGenerator<Frame> {
  const byName = new Intl.Collator('en', { numeric: true }).compare;
  const names = readdirSync(dir).filter((name) => IMAGE_FILE.test(name)).sort(byName);
  if (names.length === 0) throw new UserError(`No image files found in ${dir}`);
  let index = 0;
  for (const name of names) {
    if (signal?.aborted) return;
    const image = await readImage(path.join(dir, name), config, signal);
    if (!image) return;
    yield { image, timeMs: (index++ * 1000) / config.capture.fps };
  }
}

async function readImage(file: string, config: Config, signal?: AbortSignal): Promise<Image | null> {
  try {
    if (/\.png$/i.test(file)) return decodePng(readFileSync(file));
    if (/\.p[gp]m$/i.test(file)) return decodePnm(readFileSync(file));
  } catch (error) {
    if (!(error instanceof UnsupportedImageError)) {
      throw new UserError(`Could not read ${file}: ${errorMessage(error)}`);
    }
  }
  const { ffmpegPath, width, height } = config.capture;
  const inputArgs = ['-i', `file:${file}`];
  for await (const image of ffmpegImages({ ffmpegPath, inputArgs, width, height, signal })) {
    return image;
  }
  if (signal?.aborted) return null;
  throw new UserError(`Could not read an image from ${file}`);
}

export function webcamInputArgs(platform: NodeJS.Platform, device: string): string[] {
  switch (platform) {
    case 'linux':
      return ['-f', 'v4l2', '-i', device];
    case 'darwin':
      return ['-f', 'avfoundation', '-framerate', '30', '-i', device];
    case 'win32':
      return ['-f', 'dshow', '-i', device.startsWith('video=') ? device : `video=${device}`];
    default:
      throw new UserError(`Webcam capture is not supported on ${platform}`);
  }
}

export function openWebcam(config: Config, signal?: AbortSignal): Source {
  return { kind: 'webcam', frames: webcamFrames(config, signal) };
}

async function* webcamFrames(config: Config, signal?: AbortSignal): AsyncGenerator<Frame> {
  const { ffmpegPath, width, height, fps } = config.capture;
  const { device, warmupFrames, stallTimeoutSeconds } = config.webcam;
  if (process.platform === 'linux' && !statSync(device, { throwIfNoEntry: false })) {
    throw new UserError(
      `Camera ${device} was not found. Check that it is plugged in, list cameras with ` +
        '"v4l2-ctl --list-devices", and set webcam.device. To test without a camera, use ' +
        '"ingest-test" or "watch --input <file or folder>".',
    );
  }
  const inputArgs = webcamInputArgs(process.platform, device);
  const stallTimeoutMs = stallTimeoutSeconds * 1000;
  // A monotonic clock, so a time sync at boot cannot upset the cooldown.
  const startedAt = performance.now();
  let seen = 0;
  try {
    const images = ffmpegImages({ ffmpegPath, inputArgs, width, height, fps, stallTimeoutMs, signal });
    for await (const image of images) {
      // Webcams adjust exposure for the first moments, which looks like motion.
      if (seen++ < warmupFrames) continue;
      yield { image, timeMs: performance.now() - startedAt };
    }
  } catch (error) {
    throw new UserError(
      `Webcam capture from ${device} stopped. ${errorMessage(error)}\n` +
        'Check that no other program is using the camera and that this user may read it ' +
        '(on Linux: sudo usermod -aG video $USER, then log in again).',
    );
  }
  if (!signal?.aborted) throw new UserError(`Webcam ${device} stopped sending frames`);
}
