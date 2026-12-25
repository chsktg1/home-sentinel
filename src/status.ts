/** A small status file that lets `serve` report whether `watch` is really running. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const FILE = 'watch-status.json';
export const HEARTBEAT_MS = 5000;
const STALE_MS = 30_000;

export interface WatchStatus {
  state: 'running' | 'stopped' | 'failed';
  source: string;
  startedAt: string;
  updatedAt: string;
  lastFrameAt: string | null;
  frames: number;
  events: number;
  error?: string;
}

export function writeStatus(dataDir: string, status: WatchStatus): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(status), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export type WatcherHealth =
  | { state: 'never-started' }
  | (Omit<WatchStatus, 'state'> & { state: WatchStatus['state'] | 'not-responding' });

export function readStatus(dataDir: string, nowMs = Date.now()): WatcherHealth {
  let status: WatchStatus;
  try {
    status = JSON.parse(readFileSync(path.join(dataDir, FILE), 'utf8')) as WatchStatus;
  } catch {
    return { state: 'never-started' };
  }
  const stale = nowMs - Date.parse(status.updatedAt) > STALE_MS;
  return status.state === 'running' && stale ? { ...status, state: 'not-responding' } : status;
}
