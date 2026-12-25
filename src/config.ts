import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { UserError, errorMessage } from './errors.js';
import type { MotionConfig } from './motion.js';
import type { RetentionPolicy } from './retention.js';

export const DEFAULT_CONFIG_FILE = 'home-sentinel.config.json';

export interface Config {
  dataDir: string;
  capture: { ffmpegPath: string; width: number; height: number; fps: number };
  webcam: { device: string; warmupFrames: number; stallTimeoutSeconds: number };
  motion: MotionConfig;
  retention: RetentionPolicy & { enforceWhileWatching: boolean };
  server: { host: string; port: number; allowNonLoopback: boolean; allowedHosts: string[] };
}

export const defaults: Config = {
  dataDir: './data',
  capture: { ffmpegPath: 'ffmpeg', width: 640, height: 360, fps: 2 },
  webcam: { device: '/dev/video0', warmupFrames: 6, stallTimeoutSeconds: 20 },
  motion: { pixelThreshold: 25, minChangedRatio: 0.01, cooldownSeconds: 10, blockSize: 4 },
  retention: { maxDays: 14, maxGB: 50, enforceWhileWatching: false },
  server: { host: '127.0.0.1', port: 8477, allowNonLoopback: false, allowedHosts: [] },
};

type Range = { min: number; max: number; integer?: boolean };

const ranges: Record<string, Range> = {
  'capture.width': { min: 16, max: 3840, integer: true },
  'capture.height': { min: 16, max: 2160, integer: true },
  'capture.fps': { min: 0.1, max: 30 },
  'webcam.warmupFrames': { min: 0, max: 1000, integer: true },
  'webcam.stallTimeoutSeconds': { min: 1, max: 3600 },
  'motion.pixelThreshold': { min: 1, max: 255 },
  'motion.minChangedRatio': { min: 0.0001, max: 1 },
  'motion.cooldownSeconds': { min: 0, max: 86_400 },
  'motion.blockSize': { min: 1, max: 64, integer: true },
  'retention.maxDays': { min: 0.01, max: 36_500 },
  'retention.maxGB': { min: 0.001, max: 1_000_000 },
  'server.port': { min: 0, max: 65_535, integer: true },
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Overlay user values on the defaults. Unknown keys and wrong types are errors. */
function merge(base: Record<string, unknown>, input: unknown, prefix: string): Record<string, unknown> {
  if (!isObject(input)) throw new UserError(`Config: ${prefix || 'the file'} must be an object`, 2);
  const result = { ...base };
  for (const [key, value] of Object.entries(input)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (!Object.hasOwn(base, key)) throw new UserError(`Config: unknown option "${name}"`, 2);
    const fallback = base[key];
    if (isObject(fallback)) {
      result[key] = merge(fallback, value, name);
      continue;
    }
    if (Array.isArray(fallback)) {
      if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
        throw new UserError(`Config: ${name} must be a list of strings`, 2);
      }
    } else if (typeof value !== typeof fallback) {
      throw new UserError(`Config: ${name} must be a ${typeof fallback}`, 2);
    }
    if (typeof value === 'string' && value.trim() === '') {
      throw new UserError(`Config: ${name} must not be empty`, 2);
    }
    const range = ranges[name];
    if (range && typeof value === 'number') {
      const valid =
        value >= range.min && value <= range.max && (!range.integer || Number.isInteger(value));
      if (!valid) {
        const kind = range.integer ? 'a whole number' : 'a number';
        throw new UserError(`Config: ${name} must be ${kind} from ${range.min} to ${range.max}`, 2);
      }
    }
    result[key] = value;
  }
  return result;
}

export function parseConfig(input: unknown): Config {
  return merge(defaults as unknown as Record<string, unknown>, input, '') as unknown as Config;
}

/**
 * Load the given file, or ./home-sentinel.config.json if it exists, or defaults.
 * A relative dataDir is resolved against the config file, not the shell's directory.
 */
export function loadConfig(options: { file?: string; dataDir?: string; port?: string } = {}): Config {
  let input: unknown = {};
  let baseDir = process.cwd();
  const file = options.file ?? (existsSync(DEFAULT_CONFIG_FILE) ? DEFAULT_CONFIG_FILE : undefined);
  if (file !== undefined) {
    try {
      input = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new UserError(`Could not read config file ${file}: ${errorMessage(error)}`, 2);
    }
    baseDir = path.dirname(path.resolve(file));
  }
  let config = parseConfig(input);
  if (options.port !== undefined) {
    const { server } = parseConfig({ server: { port: Number(options.port) } });
    config = { ...config, server: { ...config.server, port: server.port } };
  }
  const dataDir =
    options.dataDir !== undefined
      ? path.resolve(options.dataDir)
      : path.resolve(baseDir, config.dataDir);
  return { ...config, dataDir };
}
