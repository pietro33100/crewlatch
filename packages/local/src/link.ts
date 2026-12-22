// SPDX-License-Identifier: Apache-2.0
// Where the relay connection runs. In production it is a worker thread, so
// nothing the network does can stall or crash the thread that answers hooks
// (A11). If the worker dies, the front starts another and carries on as the
// same agent. `directLink` runs the same client in this thread, for tests.
import type { LinkConfig, OpenLink, RelayLink } from "./agent.js";
import {
  type ClientHandlers,
  type ClientSocket,
  type ClientStatus,
  type CmdOptions,
  RelayClient,
  type Reply,
  TIMING,
  type Welcome,
} from "./client/client.js";
import { makeScrubber } from "./scrub.js";

export const directLink =
  (open?: (url: string) => ClientSocket): OpenLink =>
  (c, handlers) => {
    const client = new RelayClient({
      relayUrl: c.relayUrl,
      room: c.room,
      token: c.token,
      agent: c.agent,
      agentId: c.agentId,
      handlers,
      scrub: makeScrubber({ home: c.home, root: c.root, token: c.token }),
      ...(open === undefined ? {} : { open }),
    });
    client.start();
    return client;
  };

type ToWorker =
  | { t: "cmd"; n: number; type: string; payload: unknown; opts: CmdOptions | undefined }
  | { t: "resync" }
  | { t: "stop" };
type FromWorker =
  | { t: "welcome"; w: Welcome }
  | { t: "events"; es: Parameters<ClientHandlers["onEvents"]>[0] }
  | { t: "status"; s: ClientStatus }
  | { t: "reply"; n: number; r: Reply };

/** The worker's side of the message channel. */
export interface WorkerPort {
  postMessage(m: unknown): void;
  on(event: "message", f: (m: unknown) => void): unknown;
}

/** Runs inside the worker: the client on one side, the front on the other. */
export const serveLink = (port: WorkerPort, config: LinkConfig, open: OpenLink): void => {
  const tell = (m: FromWorker): void => port.postMessage(m);
  const link = open(config, {
    onWelcome: (w) => tell({ t: "welcome", w }),
    onEvents: (es) => tell({ t: "events", es }),
    onStatus: (s) => tell({ t: "status", s }),
  });
  port.on("message", (raw) => {
    const m = raw as ToWorker;
    if (m.t === "resync") link.resync();
    else if (m.t === "stop") link.stop();
    else void link.cmd(m.type, m.payload, m.opts).then((r) => tell({ t: "reply", n: m.n, r }));
  });
};

/** The front's side: a worker thread, or something shaped like one. */
export interface WorkerHandle {
  postMessage(m: unknown): void;
  on(event: "message", f: (m: unknown) => void): unknown;
  on(event: "exit", f: () => void): unknown;
  on(event: "error", f: (e: Error) => void): unknown;
  terminate(): unknown;
}

const RESTART_MS = 1_000;
const RESTART_MAX_MS = 30_000;
/** Slack over the client's own timeout, for a worker that stopped answering. */
const REPLY_SLACK_MS = 250;

class WorkerLink implements RelayLink {
  private worker: WorkerHandle | null = null;
  private readonly waiting = new Map<number, (r: Reply) => void>();
  private n = 0;
  private stopped = false;
  private online = false;
  private restarts = 0;
  private agentId: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly spawn: (c: LinkConfig) => WorkerHandle,
    private readonly config: LinkConfig,
    private readonly handlers: ClientHandlers,
    private readonly log: (line: string) => void,
  ) {
    this.agentId = config.agentId;
    this.launch();
  }

  private launch(): void {
    let w: WorkerHandle;
    try {
      w = this.spawn({ ...this.config, agentId: this.agentId });
    } catch {
      this.died(null);
      return;
    }
    this.worker = w;
    w.on("message", (raw) => {
      if (w !== this.worker) return;
      const m = raw as FromWorker;
      if (m.t === "reply") {
        this.waiting.get(m.n)?.(m.r);
      } else if (m.t === "welcome") {
        this.agentId = m.w.agent?.id ?? this.agentId;
        this.restarts = 0;
        this.handlers.onWelcome(m.w);
      } else if (m.t === "events") this.handlers.onEvents(m.es);
      else {
        this.online = m.s.kind === "online";
        this.handlers.onStatus(m.s);
      }
    });
    w.on("error", (e) => this.log(`the relay worker failed: ${e.name}`));
    w.on("exit", () => this.died(w));
  }

  private died(w: WorkerHandle | null): void {
    if (this.stopped || w !== this.worker) return;
    this.worker = null;
    this.online = false;
    for (const settle of [...this.waiting.values()]) {
      settle({ ok: false, code: "timeout", message: "the relay connection restarted" });
    }
    const retryInMs = Math.min(RESTART_MAX_MS, RESTART_MS * 2 ** this.restarts);
    this.restarts = Math.min(this.restarts + 1, 10);
    this.handlers.onStatus({ kind: "offline", retryInMs });
    this.timer = setTimeout(() => this.launch(), retryInMs);
  }

  cmd(type: string, payload: unknown, opts?: CmdOptions): Promise<Reply> {
    const w = this.worker;
    const offline: Reply = { ok: false, code: "offline", message: "not connected to the relay" };
    if (this.stopped || w === null || (opts?.queue === false && !this.online)) {
      return Promise.resolve(offline);
    }
    const n = ++this.n;
    return new Promise((resolve) => {
      const settle = (r: Reply): void => {
        clearTimeout(timer);
        this.waiting.delete(n);
        resolve(r);
      };
      const timer = setTimeout(
        () => settle({ ok: false, code: "timeout", message: "the relay didn't answer in time" }),
        (opts?.timeoutMs ?? TIMING.commandMs) + REPLY_SLACK_MS,
      );
      this.waiting.set(n, settle);
      const m: ToWorker = { t: "cmd", n, type, payload, opts };
      w.postMessage(m);
    });
  }

  resync(): void {
    this.worker?.postMessage({ t: "resync" } satisfies ToWorker);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    const w = this.worker;
    this.worker = null;
    for (const settle of [...this.waiting.values()]) {
      settle({ ok: false, code: "offline", message: "not connected to the relay" });
    }
    if (w === null) return;
    // Let it close the socket properly, then make sure it is gone.
    w.postMessage({ t: "stop" } satisfies ToWorker);
    setTimeout(() => void w.terminate(), 200).unref();
  }
}

export const workerLink =
  (spawn: (c: LinkConfig) => WorkerHandle, log: (line: string) => void = () => {}): OpenLink =>
  (config, handlers) =>
    new WorkerLink(spawn, config, handlers, log);
