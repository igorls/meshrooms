/// <reference lib="webworker" />

declare const MR_PERF_HOOKS: boolean;

interface PingMsg {
  type: 'ping';
}

interface InitCanvasMsg {
  type: 'init-canvas';
  canvas: OffscreenCanvas;
  port: MessagePort;
  width: number;
  height: number;
  dpr: number;
}

interface PortPingMsg {
  type: 'port-ping';
}

interface DrawRect {
  x: number;
  y: number;
  w: number;
  h: number;
  fill: string;
}

interface PortDrawMsg {
  type: 'draw';
  seq: number;
  rects: readonly DrawRect[];
}

type WorkerInbound = PingMsg | InitCanvasMsg;
type PortInbound = PortPingMsg | PortDrawMsg;

const workerSelf = self as unknown as DedicatedWorkerGlobalScope;

if (typeof MR_PERF_HOOKS !== 'undefined' && MR_PERF_HOOKS) {
  workerSelf.addEventListener('securitypolicyviolation', event => {
    const violation = event as Event & { violatedDirective?: string; blockedURI?: string };
    workerSelf.postMessage({
      type: 'csp-violation',
      violatedDirective: violation.violatedDirective ?? '',
      blockedURI: violation.blockedURI ?? '',
    });
  });
}

let ctx: OffscreenCanvasRenderingContext2D | null = null;
let livePort: MessagePort | null = null;
let canvasWidth = 0;
let canvasHeight = 0;
let canvasDpr = 1;

function handlePortMessage(event: MessageEvent<unknown>): void {
  const msg = event.data as PortInbound | null | undefined;
  if (!msg || typeof msg !== 'object') return;

  switch (msg.type) {
    case 'port-ping':
      livePort?.postMessage({ type: 'port-pong', hasContext: ctx !== null });
      return;
    case 'draw': {
      if (!ctx) {
        livePort?.postMessage({ type: 'draw-error', seq: msg.seq, reason: 'no-context' });
        return;
      }
      ctx.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
      ctx.clearRect(0, 0, canvasWidth, canvasHeight);
      for (const r of msg.rects) {
        ctx.fillStyle = r.fill;
        ctx.fillRect(r.x, r.y, r.w, r.h);
      }
      const sample = ctx.getImageData(
        0,
        0,
        Math.max(1, Math.min(4, Math.floor(canvasWidth))),
        Math.max(1, Math.min(4, Math.floor(canvasHeight))),
      );
      let nonZeroAlpha = 0;
      for (let i = 3; i < sample.data.length; i += 4) {
        if ((sample.data[i] ?? 0) > 0) nonZeroAlpha++;
      }
      livePort?.postMessage({ type: 'drawn', seq: msg.seq, rectCount: msg.rects.length, nonZeroAlpha });
      return;
    }
  }
}

workerSelf.addEventListener('message', (event: MessageEvent<unknown>) => {
  const msg = event.data as WorkerInbound | null | undefined;
  if (!msg || typeof msg !== 'object') return;

  switch (msg.type) {
    case 'ping':
      workerSelf.postMessage({ type: 'pong', kind: 'meshrooms-render' });
      return;
    case 'init-canvas': {
      canvasWidth = msg.width;
      canvasHeight = msg.height;
      canvasDpr = msg.dpr;
      msg.canvas.width = Math.max(1, Math.round(msg.width * msg.dpr));
      msg.canvas.height = Math.max(1, Math.round(msg.height * msg.dpr));
      ctx = msg.canvas.getContext('2d');

      if (livePort) {
        livePort.onmessage = null;
        livePort.close();
      }
      livePort = msg.port;
      livePort.onmessage = handlePortMessage;
      livePort.start();
      workerSelf.postMessage({ type: 'canvas-ready', ok: ctx !== null });
      return;
    }
  }
});

export {};
