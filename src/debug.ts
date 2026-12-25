// Opt-in tracing for hard-to-reproduce sync issues. Enable from the
// developer console with:  localStorage.setItem("docmost-debug", "1")
// (survives restarts, so startup behaviour can be traced too).
export function debugOn(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem("docmost-debug") === "1";
  } catch {
    return false;
  }
}

function emit(args: unknown[]): void {
  console.log("[docmost-debug]", ...args);
  // also kept in memory (last 500 lines) so early-startup traces survive
  const w = globalThis as any;
  const buf: string[] = (w.__docmostDebugLog ??= []);
  buf.push(`${new Date().toISOString().slice(11, 23)} ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`);
  if (buf.length > 500) buf.shift();
}

export function dbg(...args: unknown[]): void {
  if (debugOn()) emit(args);
}

export function dbgStack(label: string, ...args: unknown[]): void {
  if (!debugOn()) return;
  const stack = (new Error().stack ?? "").split("\n").slice(2, 7).map((l) => l.trim()).join(" <- ");
  emit([label, ...args, "@", stack]);
}
