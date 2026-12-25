import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { decodePng, decodePnm, encodePng } from '../src/codecs.js';
import { parseConfig } from '../src/config.js';
import { UserError } from '../src/errors.js';
import type { Frame } from '../src/image.js';
import { openInput, openWebcam, webcamInputArgs } from '../src/sources.js';
import { syntheticImage } from '../src/synthetic.js';
import { temporaryDir } from './helpers.js';

async function collect(frames: AsyncIterable<Frame>): Promise<Frame[]> {
  const all: Frame[] = [];
  for await (const frame of frames) all.push(frame);
  return all;
}

const noFfmpeg = { ffmpegPath: '/nonexistent/ffmpeg' };

test('PNG round trip and all five row filters', () => {
  const image = syntheticImage({ width: 33, height: 17, boxX: 5 });
  assert.deepEqual(decodePng(encodePng(image)), image);

  // A 3x5 gray image, one row per filter type, worked out by hand.
  const rows = [
    [0, 10, 20, 30], [1, 10, 10, 10], [2, 1, 1, 1], [3, 5, 5, 5], [4, 1, 1, 1],
  ];
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.concat([Buffer.alloc(4), Buffer.from(type), body, Buffer.alloc(4)]);
    out.writeUInt32BE(body.length, 0);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  };
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from([0, 0, 0, 3, 0, 0, 0, 5, 8, 0, 0, 0, 0])),
    chunk('IDAT', deflateSync(Buffer.from(rows.flat()))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  assert.deepEqual([...decodePng(png).data], [
    10, 20, 30, 10, 20, 30, 11, 21, 31, 10, 20, 30, 11, 21, 31,
  ]);
});

test('PGM headers may contain comments', () => {
  const file = Buffer.concat([Buffer.from('P5\n# note\n2 1\n255\n'), Buffer.from([7, 9])]);
  const image = decodePnm(file);
  assert.deepEqual([image.width, image.height, image.channels, [...image.data]], [2, 1, 1, [7, 9]]);
});

test('a folder is read in natural order without ffmpeg', async (t) => {
  const dir = temporaryDir(t);
  for (const width of [10, 2, 1]) {
    writeFileSync(path.join(dir, `f${width}.png`), encodePng(syntheticImage({ width, height: 4 })));
  }
  writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
  const source = openInput(dir, parseConfig({ capture: noFfmpeg }));
  const frames = await collect(source.frames);
  assert.equal(source.kind, 'folder');
  assert.deepEqual(frames.map(({ image, timeMs }) => [image.width, timeMs]), [[1, 0], [2, 500], [10, 1000]]);
});

test('missing ffmpeg, input and camera give clear errors', async (t) => {
  const dir = temporaryDir(t);
  const config = parseConfig({ capture: noFfmpeg, webcam: { device: path.join(dir, 'no-camera') } });
  const file = path.join(dir, 'clip.mp4');
  writeFileSync(file, '');
  const fails = (run: () => Promise<unknown>, message: RegExp) =>
    assert.rejects(run, (error) => error instanceof UserError && message.test(error.message));

  await fails(() => collect(openInput(file, config).frames), /ffmpeg was not found/);
  await fails(async () => openInput(path.join(dir, 'gone'), config), /Input not found/);
  await fails(() => collect(openInput(dir, config).frames), /No image files/);
  if (process.platform === 'linux') {
    await fails(() => collect(openWebcam(config).frames), /Camera .* was not found/);
  }
});

test('webcam arguments follow the platform', () => {
  assert.deepEqual(webcamInputArgs('linux', '/dev/video2'), ['-f', 'v4l2', '-i', '/dev/video2']);
  assert.deepEqual(webcamInputArgs('win32', 'USB Cam'), ['-f', 'dshow', '-i', 'video=USB Cam']);
});

/** A stand-in for ffmpeg, so the live path is covered without ffmpeg or a camera. */
function fakeCamera(t: Parameters<typeof temporaryDir>[0], script: string, stallTimeoutSeconds = 20) {
  const dir = temporaryDir(t);
  const ffmpegPath = path.join(dir, 'fake-ffmpeg.cjs');
  writeFileSync(ffmpegPath, `#!${process.execPath}\n${script}`, { mode: 0o755 });
  return parseConfig({
    capture: { ffmpegPath, width: 16, height: 16 },
    webcam: { device: dir, warmupFrames: 2, stallTimeoutSeconds },
  });
}

const posix = { skip: process.platform === 'win32' };

test('webcam: skips warm-up frames, rebuilds split frames, reports a lost camera', posix, async (t) => {
  const config = fakeCamera(t, `
    const out = Buffer.concat([1, 2, 3, 4].map((v) => Buffer.alloc(768, v)));
    process.stdout.write(out.subarray(0, 1000));
    setTimeout(() => process.stdout.write(out.subarray(1000)), 50);`);
  const seen: number[] = [];
  await assert.rejects(async () => {
    for await (const { image } of openWebcam(config).frames) {
      assert.equal(new Set(image.data).size, 1);
      seen.push(image.data[0]!);
    }
  }, /stopped sending frames/);
  assert.deepEqual(seen, [3, 4]);
});

test('webcam: a camera that goes silent is reported', posix, async (t) => {
  const config = fakeCamera(t, 'setInterval(() => {}, 1000);', 1);
  await assert.rejects(collect(openWebcam(config).frames), /No frames arrived for 1 seconds/);
});

test('webcam: stopping ends the stream without an error', posix, async (t) => {
  const config = fakeCamera(t, 'setInterval(() => process.stdout.write(Buffer.alloc(768)), 20);');
  const controller = new AbortController();
  let count = 0;
  for await (const _ of openWebcam(config, controller.signal).frames) {
    if (++count === 3) controller.abort();
  }
  assert.equal(count, 3);
});
