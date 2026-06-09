// Shared test harness: tiny assertion runner + live-server fixtures.
// Every suite runs against the real Docmost server from ../data.json,
// inside a throwaway space that is deleted afterwards.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, "..", "data.json");

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface Cfg {
  serverUrl: string;
  email: string;
  password: string;
  authToken: string;
}

export function loadCfg(): Cfg {
  const j = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
  if (!j.serverUrl) throw new Error("data.json missing serverUrl");
  return j;
}

// ---- runner ----------------------------------------------------------------

let passed = 0;
let failed = 0;
const failures: string[] = [];
let currentSuite = "";

export function suite(name: string): void {
  currentSuite = name;
  console.log(`\n=== ${name} ===`);
}

export async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  const label = `${currentSuite} › ${name}`;
  try {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e: any) {
    failed++;
    failures.push(`${label}: ${e?.message ?? e}`);
    console.log(`  ✘ ${name}\n      ${String(e?.stack ?? e).split("\n").slice(0, 4).join("\n      ")}`);
  }
}

export function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
}

export function assertEq<T>(actual: T, expected: T, msg: string): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg}\n      expected: ${b}\n      actual:   ${a}`);
}

// Poll until `fn` stops throwing or the timeout elapses — for eventually-
// consistent paths (socket fan-out, debounced persistence).
export async function eventually(fn: () => Promise<void> | void, timeoutMs = 8000, stepMs = 150): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      await fn();
      return;
    } catch (e) {
      if (Date.now() - start > timeoutMs) throw e;
      await sleep(stepMs);
    }
  }
}

// ---- live-server fixtures ----------------------------------------------

export async function createTestSpace(api: any, label: string): Promise<{ id: string; name: string }> {
  const slug = `plg${Math.random().toString(36).slice(2, 10)}`;
  const r = await api.request(`/spaces/create`, { name: `PluginTest ${label}`, slug });
  const space = r?.data ?? r;
  if (!space?.id) throw new Error("space create failed");
  return space;
}

export async function deleteTestSpace(api: any, spaceId: string): Promise<void> {
  await api.request(`/spaces/delete`, { spaceId });
}

export function summary(): number {
  console.log(`\n${passed} passed, ${failed} failed`);
  for (const f of failures) console.log(`  FAIL ${f}`);
  return failed === 0 ? 0 : 1;
}
