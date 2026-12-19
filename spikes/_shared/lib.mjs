// Shared helpers for the Phase 0 spikes. Zero dependencies. Throwaway code.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Epoch milliseconds with sub-ms precision, comparable across processes.
export const now = () => performance.timeOrigin + performance.now();

export function logDir() {
  return process.env.SPIKE_LOG_DIR || join(process.cwd(), 'logs');
}

export function log(file, rec) {
  const path = join(logDir(), file);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify({ t: now(), pid: process.pid, ...rec }) + '\n');
}

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

// Names only, never values: env values can hold secrets.
export function envNames() {
  return Object.keys(process.env)
    .filter((k) => /^(CLAUDE|MCP|ANTHROPIC|SPIKE)/.test(k))
    .sort();
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
