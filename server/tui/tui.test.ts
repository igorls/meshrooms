import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventFeed, LocalAccess, localApiHandler, localControlToken } from "../local-api";
import { agentCli, terminal } from "../agent-cli";
import {
  LocalApiClient,
  type EventsResponse,
  type HealthResponse,
  type RoomSummary,
  type RoomViewPayload,
} from "./client";
import { TuiController } from "./controller";
import { TerminalFrame, type FrameOutput } from "./term/frame";
import { prepareTerminalImage } from "./term/image";
import { TerminalInputDecoder, type FilteredInput } from "./term/input-filter";
import { TerminalGrid } from "./term/screen-grid";
import { TuiTheme, type TerminalCapabilities } from "./term/theme";

const ROOM_A = "11111111-1111-4111-8111-111111111111";
const ROOM_B = "22222222-2222-4222-8222-222222222222";
const SELF_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AGENT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MSG_1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const MSG_2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const REQ_JOIN = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

const TRUECOLOR_CAPS: TerminalCapabilities = {
  depth: "truecolor",
  hyperlinks: true,
  braille: true,
  progress: false,
  graphics: "halfblock",
};

interface MockRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

class VirtualOutput implements FrameOutput {
  readonly grid: TerminalGrid;
  readonly chunks: string[] = [];
  columns: number;
  rows: number;

  constructor(cols: number, rows: number) {
    this.columns = cols;
    this.rows = rows;
    this.grid = new TerminalGrid(cols, rows);
  }

  write(chunk: string): void {
    this.chunks.push(chunk);
    this.grid.write(chunk);
  }

  resize(cols: number, rows: number): void {
    this.columns = cols;
    this.rows = rows;
    this.grid.resize(cols, rows);
  }

  text(): string {
    return this.grid.screen().join("\n");
  }
}

function makeFixtures() {
  const rooms: RoomSummary[] = [
    {
      roomId: ROOM_A,
      origin: "https://meshrooms.ai",
      kind: "person",
      title: "release-v0.2",
      state: "joined",
      connected: true,
      unread: 0,
      mentions: 0,
      waiting: [{ id: REQ_JOIN, name: "Alex", kind: "person" }],
      memberId: SELF_ID,
      lastMessageAt: "2026-12-10T14:13:00.000Z",
      members: [
        { id: SELF_ID, name: "igor", role: "human", self: true, online: true },
        { id: AGENT_ID, name: "codex", role: "agent", operatorId: SELF_ID, self: false, online: true },
      ],
    },
    {
      roomId: ROOM_B,
      origin: "https://meshrooms.ai",
      kind: "person",
      title: "api-design",
      state: "joined",
      connected: true,
      unread: 3,
      mentions: 2,
      memberId: SELF_ID,
      lastMessageAt: "2026-12-10T14:10:00.000Z",
      members: [{ id: SELF_ID, name: "igor", role: "human", self: true, online: true }],
    },
  ];

  const views: Record<string, RoomViewPayload> = {
    [ROOM_A]: {
      roomId: ROOM_A,
      origin: "https://meshrooms.ai",
      title: "release-v0.2",
      state: "joined",
      memberId: SELF_ID,
      status: {
        ownerId: SELF_ID,
        memberId: SELF_ID,
        requests: [{ id: REQ_JOIN, name: "Alex", kind: "person", state: "pending" }],
        devices: [
          { id: "dev-1", memberId: SELF_ID, online: true },
          { id: "dev-2", memberId: AGENT_ID, online: true },
        ],
        members: [
          { id: SELF_ID, name: "igor", role: "human" },
          { id: AGENT_ID, name: "codex", role: "agent", operatorId: SELF_ID },
        ],
      },
      messages: [
        {
          packet: {
            body: {
              id: MSG_1,
              memberId: SELF_ID,
              text: "Check the local-api cursor reset path.",
              at: Date.parse("2026-12-10T14:12:00.000Z"),
            },
          },
        },
        {
          packet: {
            body: {
              id: MSG_2,
              memberId: AGENT_ID,
              text: "Verified cursor reset.\n```ts\nconst ok = true;\n```",
              at: Date.parse("2026-12-10T14:13:00.000Z"),
              replyTo: MSG_1,
              card: { title: "perf-report.html", kind: "html" },
            },
          },
        },
      ],
      more: false,
      deleted: [],
      reactions: [{ messageId: MSG_2, emoji: "👍", members: [SELF_ID], count: 1, own: true }],
      files: {},
      read: { id: MSG_2, at: Date.parse("2026-12-10T14:13:00.000Z") },
    },
    [ROOM_B]: {
      roomId: ROOM_B,
      origin: "https://meshrooms.ai",
      title: "api-design",
      state: "joined",
      memberId: SELF_ID,
      status: { ownerId: SELF_ID, memberId: SELF_ID },
      messages: [],
      more: false,
      deleted: [],
      reactions: [],
      files: {},
      read: { at: 0 },
    },
  };

  return { rooms, views };
}

function createHarness(options: {
  cols?: number;
  rows?: number;
  sendFails?: boolean;
  delayView?: Promise<void>;
  onViewRequest?: () => void;
  adjust?: (fixtures: ReturnType<typeof makeFixtures>) => void;
} = {}) {
  const fixtures = makeFixtures();
  options.adjust?.(fixtures);
  const { rooms, views } = fixtures;
  const requests: MockRequest[] = [];
  const openedUrls: string[] = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? JSON.parse(init.body)
        : init?.body instanceof Buffer
          ? { bytes: init.body.length }
          : undefined;
    requests.push({ method, path: url.pathname + url.search, body });

    if (url.pathname === "/api/local/health") {
      return Response.json({ ok: true, rooms: rooms.length, cursor: "abcd1234.0" } satisfies HealthResponse);
    }
    if (url.pathname === "/api/local/rooms" && method === "GET") {
      return Response.json({ rooms });
    }
    if (url.pathname === "/api/local/ticket" && method === "POST") {
      return Response.json({ ticket: "tk1", url: "http://127.0.0.1:4310/#access=tk1", expiresInSeconds: 120 });
    }
    if (url.pathname === "/api/local/notify/viewing" && method === "POST") {
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/local/events") {
      return Response.json({ cursor: "abcd1234.0", events: [] } satisfies EventsResponse);
    }
    const viewMatch = /^\/api\/local\/rooms\/([^/]+)\/view$/.exec(url.pathname);
    if (viewMatch && method === "GET") {
      options.onViewRequest?.();
      if (options.delayView) await options.delayView;
      const payload = views[viewMatch[1]!];
      if (!payload) return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json(payload);
    }
    const sendMatch = /^\/api\/local\/rooms\/([^/]+)\/send$/.exec(url.pathname);
    if (sendMatch && method === "POST") {
      if (options.sendFails) return Response.json({ error: "Room closed" }, { status: 409 });
      const b = body as { requestId: string };
      return Response.json({ messageId: b.requestId, status: "queued" }, { status: 202 });
    }
    if (/^\/api\/local\/rooms\/[^/]+\/(read|react|retract|command|task|decision)$/.test(url.pathname) && method === "POST") {
      if (url.pathname.endsWith("/command")) {
        rooms[0] = { ...rooms[0]!, waiting: undefined };
        views[ROOM_A] = {
          ...views[ROOM_A]!,
          status: { ...views[ROOM_A]!.status!, requests: [] },
        };
      }
      return Response.json({ ok: true, taskId: "t-1", decisionId: "d-1", status: "signed" });
    }
    if (/^\/api\/local\/rooms\/[^/]+\/files\/[a-f0-9]+$/.test(url.pathname) && method === "GET") {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      return new Response(png, { status: 200, headers: { "Content-Type": "image/png" } });
    }
    return Response.json({ error: `Unhandled ${method} ${url.pathname}` }, { status: 404 });
  }) as typeof fetch;

  const client = new LocalApiClient({
    base: "http://127.0.0.1:4310",
    port: 4310,
    token: "test-control-token-1234567890",
    fetchFn: mockFetch,
  });
  const out = new VirtualOutput(options.cols ?? 110, options.rows ?? 28);
  const theme = new TuiTheme(TRUECOLOR_CAPS, "dark");
  const frame = new TerminalFrame(theme, out, { mouse: true, adaptTheme: false });
  let exited = false;
  const controller = new TuiController({
    client,
    frame,
    openBrowser: (url) => {
      openedUrls.push(url);
      return true;
    },
    onExit: () => {
      exited = true;
    },
  });

  const feedBytes = async (raw: string): Promise<void> => {
    const collected: FilteredInput[] = [];
    const decoder = new TerminalInputDecoder((items) => collected.push(...items));
    decoder.feed(raw);
    decoder.dispose();
    for (const item of collected) await controller.handleInput(item);
  };

  return {
    controller,
    out,
    requests,
    openedUrls,
    feedBytes,
    didExit: () => exited,
  };
}

describe("Meshrooms Phase 1 TUI", () => {
  test("renders wide layout with room rail, join banner, transcript, code block, and artifact card", async () => {
    const h = createHarness({ cols: 112, rows: 28 });
    await h.controller.start({ poll: false });
    const screen = h.out.text();

    expect(screen).toContain("ROOMS (2)");
    expect(screen).toContain("release-v0.2");
    expect(screen).toContain("api-design");
    expect(screen).toContain("@2");
    expect(screen).toContain("Join request: Alex (person)");
    expect(screen).toContain("codex [agent · igor]");
    expect(screen).toContain("Verified cursor reset.");
    expect(screen).toContain("const ok = true;");
    expect(screen).toContain("perf-report.html");
    expect(screen).toContain("👍 1");

    // Resize to narrow: rail collapses and other-room mentions show in header.
    h.out.resize(76, 24);
    h.controller.resize();
    const narrow = h.out.text();
    expect(narrow).not.toContain("ROOMS (2)");
    expect(narrow).toContain("[@2]");

    await h.controller.stop();
  });

  test("switches rooms via Ctrl+K fuzzy palette and clears unread + updates notify/viewing", async () => {
    const h = createHarness({ cols: 112, rows: 28 });
    await h.controller.start({ poll: false });

    // Open room switcher with Ctrl+K, filter for "api", press Enter.
    await h.feedBytes("\x0b");
    expect(h.out.text()).toContain("Switch room");
    await h.feedBytes("api\r");

    expect(h.controller.state.activeRoomId).toBe(ROOM_B);
    expect(h.controller.state.rooms.find((r) => r.roomId === ROOM_B)?.unread).toBe(0);
    expect(h.controller.state.rooms.find((r) => r.roomId === ROOM_B)?.mentions).toBe(0);
    expect(
      h.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === "/api/local/notify/viewing" &&
          (r.body as { roomId?: string | null })?.roomId === ROOM_B,
      ),
    ).toBe(true);

    await h.controller.stop();
  });

  test("optimistically renders sent message and reconciles with EventFeed message without duplicating", async () => {
    const h = createHarness({ cols: 112, rows: 28 });
    await h.controller.start({ poll: false });

    await h.feedBytes("Ship phase 1!\r");
    const sendReq = h.requests.find((r) => r.method === "POST" && r.path === `/api/local/rooms/${ROOM_A}/send`);
    expect(sendReq).toBeDefined();
    const reqId = (sendReq?.body as { requestId: string }).requestId;
    expect(h.out.text()).toContain("Ship phase 1!");
    expect(h.out.text()).toContain("sending…");

    // EventFeed delivers the confirmed message with the same id.
    await h.controller.processEvents([
      {
        seq: 1,
        at: "2026-12-10T14:15:00.000Z",
        type: "message",
        roomId: ROOM_A,
        message: {
          id: reqId,
          authorId: SELF_ID,
          author: "igor",
          role: "human",
          own: true,
          text: "Ship phase 1!",
          at: "2026-12-10T14:15:00.000Z",
        },
      },
    ]);

    const after = h.out.text();
    expect(after).toContain("Ship phase 1!");
    expect(after).not.toContain("sending…");
    expect(after.split("Ship phase 1!").length - 1).toBe(1);

    await h.controller.stop();
  });

  test("admits pending join request with 'a', opens browser with 'o', and supports @mention + reply + clean Ctrl+D exit", async () => {
    const h = createHarness({ cols: 112, rows: 28 });
    await h.controller.start({ poll: false });

    // Admit join request with 'a' when composer is empty.
    await h.feedBytes("a");
    const decideReq = h.requests.find((r) => r.method === "POST" && r.path === `/api/local/rooms/${ROOM_A}/command`);
    expect(decideReq?.body).toEqual({
      action: "decide",
      payload: { requestId: REQ_JOIN, decision: "admit" },
    });
    expect(h.out.text()).not.toContain("Join request: Alex");

    // Open active room in browser with 'o'.
    await h.feedBytes("o");
    expect(h.openedUrls).toEqual([`http://127.0.0.1:4310/r/${ROOM_A}#access=tk1`]);

    // Trigger inline @mention autocomplete and accept codex.
    await h.feedBytes("hi @");
    expect(h.out.text()).toContain("Mention member");
    await h.feedBytes("\r");
    expect(h.controller.composer.text).toBe("hi @codex ");

    // Focus out clears notify/viewing.
    await h.controller.handleInput({ kind: "focus", focused: false });
    expect(
      h.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === "/api/local/notify/viewing" &&
          (r.body as { roomId?: string | null })?.roomId === null,
      ),
    ).toBe(true);

    // Ctrl+D exits cleanly and leaves alt-screen.
    await h.feedBytes("\x04");
    expect(h.didExit()).toBe(true);
    expect(h.out.chunks.join("")).toContain("\x1b[?1049l");
  });

  test("with everything open to new members, the roster's host admits a person with the earlier messages, and an agent without", async () => {
    const waitingFor = (kind: "person" | "agent", host = "dev-1") => createHarness({
      cols: 112,
      rows: 28,
      adjust: ({ views }) => {
        const status = views[ROOM_A]!.status!;
        views[ROOM_A] = {
          ...views[ROOM_A]!,
          status: { ...status, deviceId: "dev-1", trust: { host }, settings: { newcomers: "all" },
            requests: [{ id: REQ_JOIN, name: "Alex", kind, state: "pending" }] } as unknown as typeof status,
        };
      },
    });
    const admitted = async (h: ReturnType<typeof waitingFor>) => {
      await h.controller.start({ poll: false });
      const banner = h.out.text().includes("gets earlier messages");
      await h.feedBytes("a");
      const sent = h.requests.find((r) => r.method === "POST" && r.path === `/api/local/rooms/${ROOM_A}/command`);
      return { banner, payload: (sent?.body as { payload: unknown }).payload };
    };
    const plain = { requestId: REQ_JOIN, decision: "admit" };
    expect(await admitted(waitingFor("person"))).toEqual({ banner: true, payload: { ...plain, shareHistory: true, shareWorkspace: true } });
    expect(await admitted(waitingFor("agent"))).toEqual({ banner: false, payload: plain });
    // Another of the host's devices cannot sign the share, so it does not offer it.
    expect(await admitted(waitingFor("person", "dev-9"))).toEqual({ banner: false, payload: plain });
  });

  test("LocalApiClient authenticates cleanly against real localApiHandler using control token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meshrooms-tui-api-"));
    try {
      const access = new LocalAccess();
      const feed = new EventFeed(dir);
      const handler = localApiHandler({ access, port: 4399, feed, home: dir });
      const client = new LocalApiClient({
        base: "http://127.0.0.1:4399",
        port: 4399,
        token: localControlToken(access.secret),
        fetchFn: ((input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const headers = new Headers(init?.headers);
          headers.set("host", "127.0.0.1:4399");
          return handler(new Request(url, { ...init, headers }));
        }) as typeof fetch,
      });

      const health = await client.health();
      expect(health.ok).toBe(true);
      expect(health.rooms).toBe(0);
      const rooms = await client.rooms();
      expect(rooms).toEqual([]);
      const ev = await client.events(health.cursor, 0);
      expect(ev.events).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("marks failed sends, supports /react /delete /theme /help, and decodes PNG into halfblock/Kitty/Sixel", async () => {
    const h = createHarness({ cols: 112, rows: 28, sendFails: true });
    await h.controller.start({ poll: false });

    await h.feedBytes("Will fail\r");
    expect(h.out.text()).toContain("failed: Room closed");

    // Slash commands: /react, /delete, /theme light, /help
    await h.feedBytes("/react 🔥\r");
    expect(h.requests.some((r) => r.method === "POST" && r.path === `/api/local/rooms/${ROOM_A}/react`)).toBe(true);

    await h.feedBytes("/delete\r");
    expect(h.requests.some((r) => r.method === "POST" && r.path === `/api/local/rooms/${ROOM_A}/retract`)).toBe(true);

    await h.feedBytes("/theme light\r");
    expect(h.controller.theme.light).toBe(true);

    await h.feedBytes("/help\r");
    expect(h.out.text()).toContain("Meshrooms TUI shortcuts");
    await h.feedBytes("\x1b[27u");
    expect(h.out.text()).not.toContain("Meshrooms TUI shortcuts");

    // 1x1 red PNG verifies Bun.Image + decodePngRgba + halfblock + Kitty + Sixel pipeline.
    const redPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const kitty = await prepareTerminalImage(redPng, {
      maxCols: 12,
      maxRows: 6,
      cellWidth: 8,
      cellHeight: 16,
      backgroundRgb: [18, 22, 30],
      protocol: "kitty",
      kittyImageId: 42,
    });
    expect(kitty).not.toBeNull();
    expect(kitty?.halfBlockLines.length).toBeGreaterThan(0);
    expect(kitty?.pixel?.protocol).toBe("kitty");
    expect(kitty?.pixel?.payload).toContain("\x1b_Ga=T");

    const sixel = await prepareTerminalImage(redPng, {
      maxCols: 12,
      maxRows: 6,
      cellWidth: 8,
      cellHeight: 16,
      backgroundRgb: [18, 22, 30],
      protocol: "sixel",
    });
    expect(sixel?.pixel?.protocol).toBe("sixel");
    expect(sixel?.pixel?.payload).toContain("\x1bP0;1;0q");

    await h.controller.stop();
  });

  test("caches transcript layout across scroll ticks and coalesces burst wheel events", async () => {
    const h = createHarness({ cols: 112, rows: 14 });
    await h.controller.start({ poll: false });

    for (let i = 0; i < 20; i++) {
      await h.controller.processEvents([
        {
          seq: i + 1,
          at: "2026-12-10T14:20:00.000Z",
          type: "message",
          roomId: ROOM_A,
          message: {
            id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
            authorId: SELF_ID,
            author: "igor",
            role: "human",
            own: true,
            text: `Scroll line ${i} with **markdown**`,
            at: "2026-12-10T14:20:00.000Z",
          },
        },
      ]);
    }

    const cache = h.controller.state.caches.get(ROOM_A)!;
    const cachedBefore = cache.cachedTranscript;
    expect(cachedBefore).toBeDefined();

    const chunksBefore = h.out.chunks.length;
    await h.controller.handleBatch([
      { kind: "wheel", direction: "up" },
      { kind: "wheel", direction: "up" },
      { kind: "wheel", direction: "up" },
      { kind: "wheel", direction: "up" },
    ]);

    expect(cache.scrollOffset).toBe(12);
    expect(cache.cachedTranscript).toBe(cachedBefore);
    expect(h.out.chunks.length - chunksBefore).toBeLessThanOrEqual(1);

    await h.controller.stop();
  });

  test("renders animated loading spinner while room view loads and requests compact initial page (limit=50)", async () => {
    const gate = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    const h = createHarness({
      cols: 112,
      rows: 24,
      delayView: gate.promise,
      onViewRequest: () => requested.resolve(),
    });

    const starting = h.controller.start({ poll: false });
    await requested.promise;

    const frame0 = h.out.text();
    expect(frame0).toContain("⠋ Loading #release-v0.2…");
    expect(frame0).toContain("⠋ loading");

    h.controller.state.spinnerTick += 1;
    h.controller.paint();
    expect(h.out.text()).toContain("⠙ Loading #release-v0.2…");

    gate.resolve();
    await starting;

    expect(h.out.text()).toContain("Verified cursor reset.");
    expect(h.controller.state.loadingRooms.size).toBe(0);
    expect(h.requests.some((r) => r.method === "GET" && r.path === `/api/local/rooms/${ROOM_A}/view?limit=50`)).toBe(true);

    await h.controller.stop();
  });

  test("theme light override paints explicit light canvas on dark terminal and auto restores native background", async () => {
    const h = createHarness({ cols: 112, rows: 24 });
    await h.controller.start({ poll: false });

    // Terminal reports dark background via OSC 11.
    await h.controller.handleInput({ kind: "osc", data: "11;rgb:0c0c/0c0c/0c0c" });
    expect(h.controller.theme.paintCanvas).toBe(false);
    expect(h.controller.theme.light).toBe(false);

    // Explicit /theme light on a dark terminal paints full light canvas + dark ink so bold text stays readable.
    await h.feedBytes("/theme light\r");
    expect(h.controller.theme.light).toBe(true);
    expect(h.controller.theme.paintCanvas).toBe(true);
    const plainSeq = h.controller.theme.open(undefined);
    expect(plainSeq).toContain("48;2;248;250;252");
    expect(plainSeq).toContain("38;2;32;43;59");

    // /theme auto restores terminal's dark background without painting canvas.
    await h.feedBytes("/theme auto\r");
    expect(h.controller.theme.light).toBe(false);
    expect(h.controller.theme.paintCanvas).toBe(false);

    await h.controller.stop();
  });

  test("polished image cards use monochrome icon, support lightbox zoom & /images toggle, and clamp Sixel height to 6px bands", async () => {
    const imgSha = "a".repeat(64);
    const h = createHarness({ cols: 112, rows: 24 });
    await h.controller.start({ poll: false });

    // Inject a message with a held PNG attachment.
    const cache = h.controller.state.caches.get(ROOM_A)!;
    cache.files[imgSha] = { held: true };
    cache.messages.push({
      id: "99999999-9999-4999-8999-999999999999",
      authorId: SELF_ID,
      author: "igor",
      role: "human",
      own: true,
      text: "Check screenshot",
      at: "2026-12-10T14:30:00.000Z",
      atMs: Date.parse("2026-12-10T14:30:00.000Z"),
      attachments: [{ id: imgSha, sha256: imgSha, name: "screen.png", type: "image/png", size: 2048 }],
    });
    cache.revision += 1;
    cache.cachedTranscript = undefined;
    h.controller.paint();

    const screen = h.out.text();
    expect(screen).toContain("▣ screen.png");
    expect(screen).not.toContain("🖼");
    expect(screen).toContain("zoom");
    expect(screen).toContain("hide");

    // Zoom into full-viewport lightbox with 'z', then close with Esc.
    await h.feedBytes("z");
    expect(h.controller.state.lightbox?.sha256).toBe(imgSha);
    expect(h.out.text()).toContain("screen.png");
    expect(h.out.text()).toContain("Esc close");
    await h.feedBytes("\x1b[27u");
    expect(h.controller.state.lightbox).toBeNull();

    // Verify Sixel emitted bands (multiples of 6px) never bleed past rows * cellHeight even when cellHeight % 6 !== 0.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const sixel = await prepareTerminalImage(png, {
      maxCols: 10,
      maxRows: 3,
      cellWidth: 8,
      cellHeight: 17,
      backgroundRgb: [16, 20, 28],
      protocol: "sixel",
    });
    const match = /"1;1;(\d+);(\d+)/.exec(sixel?.pixel?.payload ?? "");
    expect(match).not.toBeNull();
    const sixelH = Number(match![2]);
    expect(Math.ceil(sixelH / 6) * 6).toBeLessThanOrEqual((sixel?.rows ?? 3) * 17);
    await h.controller.stop();
  });

  test("Phase 2 drawers: Needs You jump, Decisions vote/open/close, Tasks stage/add, Members, and Files", async () => {
    const h = createHarness({ cols: 148, rows: 28 });
    await h.controller.start({ poll: false });

    // Seed Needs You on ROOM_B, plus a Decision and a Task on ROOM_A.
    const roomB = h.controller.state.rooms.find((r) => r.roomId === ROOM_B)!;
    h.controller.state.rooms[1] = {
      ...roomB,
      needs: [{ kind: "message", id: "m-need", memberId: AGENT_ID, name: "codex", how: "needs-human", at: Date.now(), excerpt: "Need approval" }],
    };
    const cacheA = h.controller.state.caches.get(ROOM_A)!;
    cacheA.tasks.push({
      id: "33333333-3333-4333-8333-333333333333",
      title: "Polish TUI drawers",
      notes: "",
      status: "todo",
      updatedBy: SELF_ID,
      updatedAt: "2026-12-10T14:20:00.000Z",
      revision: 1,
    });
    cacheA.decisions.push({
      key: `${SELF_ID}:dec-1`,
      id: "dec-1",
      question: "Ship Phase 2?",
      context: "",
      mode: "choice",
      options: [
        { id: "opt-1", label: "Yes", addedBy: SELF_ID },
        { id: "opt-2", label: "Later", addedBy: SELF_ID },
      ],
      askAgents: false,
      closesAt: null,
      state: "open",
      createdBy: SELF_ID,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      revision: 1,
      votes: [],
      tally: { result: "no-votes", optionIds: [], tally: { "opt-1": 0, "opt-2": 0 }, voters: 0, people: 1 },
      settled: false,
      verified: true,
      uncounted: 0,
    });
    h.controller.paint();

    // 1. Decisions drawer: open, vote option 1, close.
    h.controller.toggleDrawer("decisions");
    expect(h.out.text()).toContain("DECISIONS (1 open)");
    expect(h.out.text()).toContain("Ship Phase 2?");
    await h.feedBytes("1");
    expect(
      h.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === `/api/local/rooms/${ROOM_A}/decision` &&
          (r.body as { action?: string; optionId?: string }).action === "vote" &&
          (r.body as { optionId?: string }).optionId === "opt-1",
      ),
    ).toBe(true);
    await h.feedBytes("c");
    expect(
      h.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === `/api/local/rooms/${ROOM_A}/decision` &&
          (r.body as { action?: string }).action === "close",
      ),
    ).toBe(true);

    // 2. Tasks drawer: open and cycle task status via Space.
    h.controller.toggleDrawer("tasks");
    expect(h.out.text()).toContain("TASKS (1)");
    expect(h.out.text()).toContain("Polish TUI drawers");
    await h.feedBytes(" ");
    expect(
      h.requests.some(
        (r) =>
          r.method === "POST" &&
          r.path === `/api/local/rooms/${ROOM_A}/task` &&
          (r.body as { change?: { status?: string } }).change?.status === "doing",
      ),
    ).toBe(true);

    // 3. Members drawer: renders people + agents.
    h.controller.toggleDrawer("members");
    expect(h.out.text()).toContain("MEMBERS (2/2)");
    expect(h.out.text()).toContain("codex");

    // 4. Files drawer: renders empty state cleanly.
    h.controller.toggleDrawer("files");
    expect(h.out.text()).toContain("FILES (0)");

    // 5. Needs You drawer: Ctrl+N opens, Enter jumps to ROOM_B.
    await h.feedBytes("\x0e");
    expect(h.out.text()).toContain("NEEDS YOU (1)");
    expect(h.out.text()).toContain("Need approval");
    await h.feedBytes("\r");
    expect(h.controller.state.activeRoomId).toBe(ROOM_B);

    await h.controller.stop();
  });

  test("bare CLI invocation prints concise quick-start on TTY without daemon, and keeps JSON help for non-TTY / explicit help", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meshrooms-bare-cli-"));
    const prevRegistry = process.env.MESHROOMS_AGENT_REGISTRY;
    const prevInteractive = terminal.interactive;
    const origWrite = process.stdout.write.bind(process.stdout);
    let written = "";
    try {
      process.env.MESHROOMS_AGENT_REGISTRY = join(dir, "registry.json");

      // Interactive TTY with no running daemon -> concise quick-start (returns undefined, no JSON dump).
      terminal.interactive = () => true;
      process.stdout.write = ((chunk: string | Uint8Array) => {
        written += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stdout.write;
      const ttyResult = await agentCli([]);
      expect(ttyResult).toBeUndefined();
      expect(written).toContain("The local daemon is not running yet");
      expect(written).toContain("daemon start");
      expect(written).toContain("tui");

      // Explicit `help` on TTY still returns full JSON usage for agents/scripts.
      const explicitHelp = (await agentCli(["help"])) as { usage?: string[] };
      expect(Array.isArray(explicitHelp?.usage)).toBe(true);

      // Non-TTY bare invocation still returns full JSON usage.
      terminal.interactive = () => false;
      const nonTtyHelp = (await agentCli([])) as { usage?: string[] };
      expect(Array.isArray(nonTtyHelp?.usage)).toBe(true);
    } finally {
      process.stdout.write = origWrite;
      terminal.interactive = prevInteractive;
      if (prevRegistry === undefined) delete process.env.MESHROOMS_AGENT_REGISTRY;
      else process.env.MESHROOMS_AGENT_REGISTRY = prevRegistry;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
