/**
 * EngineClient: the typed protocol client over a Transport (docs/02 §7).
 *
 * - Command ids are c1, c2, … and every id gets exactly one reply (late or duplicate replies are dropped).
 * - Each command has a timeout (default 30 s; vod.add 120 s; logs.export 60 s; clip.preview 10 min,
 *   since a proxy build waits its turn behind the others the engine is making, one at a time).
 * - A request line over MAX_LINE_BYTES (1 MiB, newline included, as the engine counts) is never sent:
 *   the call fails at once with LINE_TOO_LONG {cmd, max_bytes}, which the engine would answer anyway.
 * - Errors arrive as a typed EngineErr {code, key, params}; the UI shows strings[key] and a small "code: X".
 * - `hello {app_version}` goes out on start and again after every engine (re)start.
 * - A protocol other than 1 puts the client in "mismatch" → the app shows the "Please reinstall" screen.
 * - The engine sends engine.heartbeat every 5 s, idle too. No line at all for `aliveTimeoutMs`
 *   (default 30 s) while ready → `responsive: false` until the next line arrives.
 */
import { Listeners, type Transport } from "./transport";
import {
  PROTOCOL_VERSION,
  type ArgsOf,
  type CommandName,
  type EventMap,
  type EventName,
  type HelloReply,
  type ReplyOf,
  type WireError,
} from "./types";

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_ALIVE_TIMEOUT_MS = 30_000;
export const COMMAND_TIMEOUTS_MS: Partial<Record<CommandName, number>> = {
  "vod.add": 120_000,
  "logs.export": 60_000,
  "clip.preview": 600_000,
  // T5: a long video's 540p copy is made before the reply (it waits behind clip proxies too).
  "asset.import": 1_800_000,
};
/** Longest request line the engine reads, newline included (protocol.MAX_LINE_BYTES). */
export const MAX_LINE_BYTES = 1 << 20;

/** UTF-8 bytes of a line plus its newline, counted only when it could pass `limit` (a JS char is 1 to 3 bytes). */
function overLimit(line: string, limit: number): number | null {
  if (line.length * 3 + 1 <= limit) return null;
  const bytes = new TextEncoder().encode(line).length + 1;
  return bytes > limit ? bytes : null;
}

export class EngineErr extends Error {
  readonly code: string;
  readonly key: string;
  readonly params: Record<string, unknown>;

  constructor(code: string, key: string, params: Record<string, unknown> = {}) {
    super(`${code} (${key})`);
    this.name = "EngineErr";
    this.code = code;
    this.key = key;
    this.params = params;
  }

  static fromWire(e: Partial<WireError> | null | undefined): EngineErr {
    const code = typeof e?.code === "string" && e.code ? e.code : "INTERNAL";
    const key = typeof e?.key === "string" && e.key ? e.key : "err.internal";
    const params = e?.params && typeof e.params === "object" ? (e.params as Record<string, unknown>) : {};
    return new EngineErr(code, key, params);
  }

  /** Anything thrown → EngineErr (unknown errors become err.internal). */
  static from(e: unknown): EngineErr {
    if (e instanceof EngineErr) return e;
    return new EngineErr("INTERNAL", "err.internal", {});
  }
}

export type EngineState = "starting" | "ready" | "stopped" | "mismatch";

export interface ClientSnapshot {
  state: EngineState;
  hello: HelloReply | null;
  exitCode: number | null;
  /** false when a ready engine has sent nothing (not even a heartbeat) for aliveTimeoutMs. */
  responsive: boolean;
}

interface Pending {
  cmd: string;
  resolve: (data: unknown) => void;
  reject: (err: EngineErr) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ClientOptions {
  appVersion: string;
  defaultTimeoutMs?: number;
  timeouts?: Partial<Record<CommandName, number>>;
  /** 0 turns the heartbeat watch off. */
  aliveTimeoutMs?: number;
}

export class EngineClient {
  private seq = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly events = new Map<string, Listeners<[unknown]>>();
  private readonly anyEvent = new Listeners<[string, unknown]>();
  private readonly stateListeners = new Listeners<[ClientSnapshot]>();
  private readonly startedListeners = new Listeners<[]>();
  private waiters: { resolve: () => void; reject: (e: EngineErr) => void }[] = [];
  private unsubs: (() => void)[] = [];
  private helloRound = 0;
  private aliveTimer: ReturnType<typeof setInterval> | null = null;
  private lastLineAt = Date.now();

  state: EngineState = "starting";
  hello: HelloReply | null = null;
  exitCode: number | null = null;
  responsive = true;

  constructor(
    readonly transport: Transport,
    private readonly opts: ClientOptions,
  ) {}

  /** Subscribe to the transport and say hello. Call once. */
  start(): void {
    if (this.unsubs.length) return;
    this.unsubs.push(this.transport.onLine((line) => this.handleLine(line)));
    this.unsubs.push(this.transport.onExit((info) => this.handleExit(info.code)));
    this.unsubs.push(this.transport.onStarted(() => this.handleStarted()));
    const alive = this.opts.aliveTimeoutMs ?? DEFAULT_ALIVE_TIMEOUT_MS;
    if (alive > 0) this.aliveTimer = setInterval(() => this.checkAlive(alive), Math.min(5000, alive));
    void this.sayHello();
  }

  /** Unsubscribe and fail everything still waiting. */
  stop(): void {
    for (const u of this.unsubs.splice(0)) u();
    if (this.aliveTimer) clearInterval(this.aliveTimer);
    this.aliveTimer = null;
    this.failAll(new EngineErr("ENGINE_STOPPED", "err.engine_stopped"));
  }

  snapshot(): ClientSnapshot {
    return { state: this.state, hello: this.hello, exitCode: this.exitCode, responsive: this.responsive };
  }

  onState(cb: (s: ClientSnapshot) => void): () => void {
    return this.stateListeners.add(cb);
  }

  /** Fires after every successful hello that follows an engine (re)start. */
  onReady(cb: () => void): () => void {
    return this.startedListeners.add(cb);
  }

  on<E extends EventName>(name: E, cb: (data: EventMap[E]) => void): () => void {
    let set = this.events.get(name);
    if (!set) {
      set = new Listeners<[unknown]>();
      this.events.set(name, set);
    }
    return set.add(cb as (d: unknown) => void);
  }

  onAnyEvent(cb: (name: string, data: unknown) => void): () => void {
    return this.anyEvent.add(cb);
  }

  /** Ask the host to restart the engine; `hello` follows on its `started`. */
  async restart(): Promise<void> {
    this.setState("starting");
    try {
      await this.transport.restartEngine();
    } catch (e) {
      this.setState("stopped");
      throw EngineErr.from(e);
    }
  }

  /** Send one command and wait for its single reply. */
  async call<C extends CommandName>(cmd: C, args: ArgsOf<C>, opts?: { timeoutMs?: number }): Promise<ReplyOf<C>> {
    if (this.state === "mismatch") throw new EngineErr("PROTOCOL_MISMATCH", "err.protocol_mismatch");
    if (this.state === "stopped") throw new EngineErr("ENGINE_STOPPED", "err.engine_stopped");
    if (this.state === "starting") await this.whenReady();
    return (await this.rawCall(cmd, args as Record<string, unknown>, this.timeoutFor(cmd, opts?.timeoutMs))) as ReplyOf<C>;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  // --- internals -----------------------------------------------------------

  private timeoutFor(cmd: CommandName, override?: number): number {
    return override ?? this.opts.timeouts?.[cmd] ?? COMMAND_TIMEOUTS_MS[cmd] ?? this.opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private whenReady(): Promise<void> {
    if (this.state === "ready") return Promise.resolve();
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  private rawCall(cmd: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = `c${++this.seq}`;
    const line = JSON.stringify({ v: PROTOCOL_VERSION, id, cmd, args });
    if (overLimit(line, MAX_LINE_BYTES) !== null) {
      return Promise.reject(new EngineErr("LINE_TOO_LONG", "err.protocol", { cmd, max_bytes: MAX_LINE_BYTES }));
    }
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new EngineErr("TIMEOUT", "err.timeout", { cmd }));
      }, timeoutMs);
      this.pending.set(id, { cmd, resolve, reject, timer });
      this.transport.send(line).catch(() => {
        const p = this.pending.get(id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(id);
        reject(new EngineErr("ENGINE_STOPPED", "err.engine_stopped", { cmd }));
      });
    });
  }

  private async sayHello(): Promise<void> {
    const round = ++this.helloRound;
    this.setState("starting");
    try {
      const reply = (await this.rawCall(
        "hello",
        { app_version: this.opts.appVersion },
        this.timeoutFor("hello"),
      )) as HelloReply;
      if (round !== this.helloRound) return; // a newer (re)start took over
      this.hello = reply;
      if (reply?.protocol !== PROTOCOL_VERSION) {
        this.setState("mismatch");
        this.flushWaiters(new EngineErr("PROTOCOL_MISMATCH", "err.protocol_mismatch", {
          engine: reply?.protocol ?? null,
          app: PROTOCOL_VERSION,
        }));
        return;
      }
      this.exitCode = null;
      this.markAlive();
      this.setState("ready");
      this.flushWaiters(null);
      this.startedListeners.emit();
    } catch (e) {
      if (round !== this.helloRound) return;
      const err = EngineErr.from(e);
      if (err.code === "PROTOCOL_MISMATCH") {
        this.setState("mismatch");
      } else if (this.state !== "stopped") {
        // No answer to hello: the engine is not usable. The UI offers Restart.
        this.setState("stopped");
      }
      this.flushWaiters(err);
    }
  }

  private flushWaiters(err: EngineErr | null): void {
    const ws = this.waiters.splice(0);
    for (const w of ws) {
      if (err) w.reject(err);
      else w.resolve();
    }
  }

  /** Fail every command already sent (their replies will never come). */
  private failPending(err: EngineErr): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(new EngineErr(err.code, err.key, { ...err.params, cmd: p.cmd }));
    }
  }

  /** Fail sent commands and callers still waiting for hello. */
  private failAll(err: EngineErr): void {
    this.failPending(err);
    this.flushWaiters(err);
  }

  private handleExit(code: number | null): void {
    this.exitCode = code;
    this.helloRound++; // a hello still in flight belongs to the dead process
    this.setState("stopped");
    this.failAll(new EngineErr("ENGINE_STOPPED", "err.engine_stopped", { exit_code: code }));
  }

  private handleStarted(): void {
    // A fresh engine process: replies to earlier ids will never come. Callers still
    // waiting for hello keep waiting; the new hello below serves them.
    this.failPending(new EngineErr("ENGINE_RESTARTED", "err.engine_restarted"));
    void this.sayHello();
  }

  private markAlive(): void {
    this.lastLineAt = Date.now();
    if (!this.responsive) {
      this.responsive = true;
      this.stateListeners.emit(this.snapshot());
    }
  }

  private checkAlive(timeoutMs: number): void {
    if (this.state !== "ready" || !this.responsive) return;
    if (Date.now() - this.lastLineAt > timeoutMs) {
      this.responsive = false;
      this.stateListeners.emit(this.snapshot());
    }
  }

  private handleLine(line: string): void {
    this.markAlive();
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      console.warn("engine: not JSON", line.slice(0, 200));
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.event === "string") {
      const data = msg.data ?? {};
      this.events.get(msg.event)?.emit(data);
      this.anyEvent.emit(msg.event, data);
      return;
    }
    const id = typeof msg.id === "string" ? msg.id : null;
    if (id === null) {
      // The engine could not read one of our lines (no id to answer). Logged only.
      console.warn("engine: reply without id", msg.error ?? msg);
      return;
    }
    const p = this.pending.get(id);
    if (!p) return; // late (timed out) or duplicate reply: exactly one reply per id
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (msg.ok === true) p.resolve(msg.data ?? {});
    else p.reject(EngineErr.fromWire(msg.error as WireError | undefined));
  }

  private setState(s: EngineState): void {
    if (this.state === s) return;
    this.state = s;
    this.stateListeners.emit(this.snapshot());
  }
}
