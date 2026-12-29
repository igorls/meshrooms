/**
 * Local-API HTTP and long-poll client for the Meshrooms TUI.
 *
 * Connects to the per-user machine daemon on 127.0.0.1 using the HMAC hello
 * proof (`provenDaemon`) and control bearer token (no Origin / Sec-Fetch-Site).
 */

import type { DigestItem } from "../../src/browser/attention";
import type { TaskBody } from "../../src/browser/board";
import type { DecisionBody, VoteBody } from "../../src/browser/decisions";
import type { TaskStatus } from "../../src/collab";
import { localControlToken, provenDaemon, type LocalEvent } from "../local-api";
import type { LocalMessage, RoomState } from "../person";
export interface RoomMemberInfo {
  readonly id: string;
  readonly name: string;
  readonly role: "human" | "agent";
  readonly operatorId?: string;
  readonly self: boolean;
  readonly online: boolean;
}

export interface WaitingRequest {
  readonly id: string;
  readonly name: string;
  readonly kind?: string;
  /** Admitting them here also gives them the room's earlier messages, as the room's setting says. */
  readonly everything?: true;
}

export interface RoomSummary {
  readonly roomId: string;
  readonly origin: string;
  readonly kind: "person" | "companion";
  readonly title: string | null;
  readonly state: RoomState;
  readonly code?: string;
  readonly reason?: string;
  readonly connected: boolean;
  readonly unread: number;
  readonly mentions: number;
  readonly waiting?: readonly WaitingRequest[];
  readonly needs?: readonly DigestItem[];
  readonly memberId?: string;
  readonly lastMessageAt: string | null;
  readonly members: readonly RoomMemberInfo[];
}

export interface AttachmentInfo {
  readonly id: string;
  readonly sha256: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

export interface CardInfo {
  readonly title?: string;
  readonly frame?: string;
  readonly attachmentId?: string;
  readonly kind?: string;
}

export interface RoomMessageRecord {
  readonly id: string;
  readonly authorId: string;
  readonly author: string;
  readonly role: "human" | "agent";
  readonly operatorName?: string;
  readonly own: boolean;
  readonly text: string;
  readonly at: string;
  readonly atMs: number;
  readonly replyTo?: string;
  readonly topicTag?: string;
  readonly surface?: string;
  readonly deleted?: true;
  readonly attachments?: readonly AttachmentInfo[];
  readonly card?: CardInfo;
  readonly pending?: true;
  readonly failed?: string;
}

export interface ReactionChip {
  readonly messageId: string;
  readonly emoji: string;
  readonly count: number;
  readonly own: boolean;
}

export interface RoomStatusPayload {
  readonly ownerId?: string;
  readonly memberId?: string;
  readonly deviceId?: string;
  /** What new members can see of the room's past (src/browser/roster-newcomers.ts). */
  readonly settings?: { readonly newcomers?: unknown; readonly historyForNewcomers?: unknown; readonly decisionRules?: unknown };
  /** The device that signs who is in the room, and so what is shared with whom it admits. */
  readonly trust?: { readonly host?: string };
  readonly requests?: readonly {
    readonly id: string;
    readonly name: string;
    readonly kind?: string;
    readonly state: string;
  }[];
  readonly devices?: readonly {
    readonly id: string;
    readonly memberId?: string;
    readonly online?: boolean;
  }[];
  readonly members?: readonly {
    readonly id: string;
    readonly name: string;
    readonly role?: "human" | "agent";
    readonly operatorId?: string;
    readonly note?: string;
    readonly harness?: string;
    readonly model?: string;
  }[];
}

export interface RoomViewPayload {
  readonly roomId: string;
  readonly origin: string;
  readonly title: string | null;
  readonly state: RoomState;
  readonly reason?: string;
  readonly memberId: string | null;
  readonly status: RoomStatusPayload | null;
  readonly messages: readonly RawViewMessage[];
  readonly more: boolean;
  readonly deleted: readonly string[];
  readonly reactions: readonly RawReactionChip[];
  readonly taskOps?: readonly TaskBody[];
  readonly decisionOps?: readonly (DecisionBody | VoteBody)[];
  readonly files: Readonly<Record<string, { readonly held: boolean; readonly transfer?: unknown }>>;
  readonly read: { readonly id?: string; readonly at: number };
}

export interface RawViewMessage {
  readonly packet: {
    readonly body: {
      readonly id: string;
      readonly memberId: string;
      readonly text?: string;
      readonly at: number;
      readonly replyTo?: string;
      readonly topicTag?: string;
      readonly surface?: string;
      readonly attachments?: readonly {
        readonly id?: string;
        readonly sha256: string;
        readonly name: string;
        readonly type?: string;
        readonly size: number;
      }[];
      readonly card?: CardInfo;
    };
  };
  readonly retracted?: boolean;
}

export interface RawReactionChip {
  readonly messageId: string;
  readonly emoji: string;
  readonly members?: readonly string[];
  readonly count?: number;
  readonly own?: boolean;
}

export interface EventsResponse {
  readonly cursor: string;
  readonly events: readonly LocalEvent[];
  readonly reset?: true;
}

export interface UploadedFileRef {
  readonly id?: string;
  readonly sha256: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

export interface HealthResponse {
  readonly ok: boolean;
  readonly rooms: number;
  readonly cursor: string;
}

export interface LocalApiClientConfig {
  readonly base: string;
  readonly token: string;
  readonly port: number;
  readonly fetchFn?: typeof fetch;
}

export class LocalApiClientError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export class LocalApiClient {
  readonly base: string;
  readonly port: number;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;

  constructor(config: LocalApiClientConfig) {
    this.base = config.base.replace(/\/$/, "");
    this.token = config.token;
    this.port = config.port;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  static async connect(dir: string, isOurDaemon: (pid: number) => boolean): Promise<LocalApiClient> {
    const { base, record } = await provenDaemon(dir, isOurDaemon, "the terminal UI could not connect");
    return new LocalApiClient({
      base,
      port: record.port,
      token: localControlToken(record.secret),
    });
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: { readonly body?: unknown; readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
  ): Promise<T> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const response = await this.fetchFn(`${this.base}${path}`, {
      method,
      redirect: "error",
      signal,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const message = typeof payload["error"] === "string" ? payload["error"] : `Local API answered ${response.status}.`;
      const code = typeof payload["code"] === "string" ? payload["code"] : undefined;
      throw new LocalApiClientError(response.status, message, code);
    }
    return payload as T;
  }

  health(signal?: AbortSignal): Promise<HealthResponse> {
    return this.requestJson<HealthResponse>("GET", "/api/local/health", { signal });
  }

  async rooms(signal?: AbortSignal): Promise<RoomSummary[]> {
    const res = await this.requestJson<{ readonly rooms: RoomSummary[] }>("GET", "/api/local/rooms", { signal });
    return res.rooms ?? [];
  }

  view(
    roomId: string,
    options: { readonly limit?: number; readonly before?: string; readonly signal?: AbortSignal } = {},
  ): Promise<RoomViewPayload> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    if (options.before) params.set("before", options.before);
    const qs = params.toString();
    return this.requestJson<RoomViewPayload>(
      "GET",
      `/api/local/rooms/${roomId}/view${qs ? `?${qs}` : ""}`,
      { signal: options.signal },
    );
  }

  events(after: string, waitSeconds = 25, signal?: AbortSignal): Promise<EventsResponse> {
    const qs = new URLSearchParams({ after, wait: String(waitSeconds) }).toString();
    return this.requestJson<EventsResponse>("GET", `/api/local/events?${qs}`, {
      signal,
      timeoutMs: (waitSeconds + 15) * 1_000,
    });
  }

  sendMessage(
    roomId: string,
    input: {
      readonly text: string;
      readonly requestId: string;
      readonly replyTo?: string;
      readonly attachments?: readonly { readonly sha256: string; readonly name: string }[];
    },
  ): Promise<{ readonly messageId: string; readonly status: string }> {
    return this.requestJson("POST", `/api/local/rooms/${roomId}/send`, { body: input });
  }

  markRead(roomId: string, messageId: string): Promise<unknown> {
    return this.requestJson("POST", `/api/local/rooms/${roomId}/read`, { body: { messageId } });
  }

  react(roomId: string, messageId: string, emoji: string, requestId: string): Promise<unknown> {
    return this.requestJson("POST", `/api/local/rooms/${roomId}/react`, {
      body: { requestId, messageId, emoji },
    });
  }

  retract(roomId: string, messageId: string, requestId: string): Promise<unknown> {
    return this.requestJson("POST", `/api/local/rooms/${roomId}/retract`, {
      body: { requestId, messageId },
    });
  }

  /** `everything`: the person admitted also gets the room's earlier messages, tasks, decisions, documents and canvas. */
  decideJoinRequest(roomId: string, requestId: string, decision: "admit" | "decline", everything = false): Promise<unknown> {
    return this.requestJson("POST", `/api/local/rooms/${roomId}/command`, {
      body: {
        action: "decide",
        payload: { requestId, decision, ...(everything && decision === "admit" ? { shareHistory: true, shareWorkspace: true } : {}) },
      },
    });
  }

  mutateTask(
    roomId: string,
    input: {
      readonly requestId: string;
      readonly taskId?: string;
      readonly change?: {
        readonly title?: string;
        readonly notes?: string;
        readonly status?: TaskStatus;
        readonly assigneeId?: string | null;
        readonly issue?: string | null;
        readonly topicTag?: string | null;
      };
      readonly removed?: boolean;
    },
  ): Promise<{ readonly taskId: string; readonly status: string }> {
    return this.requestJson("POST", `/api/local/rooms/${roomId}/task`, { body: input });
  }

  mutateDecision(
    roomId: string,
    input: Record<string, unknown>,
  ): Promise<{ readonly decisionId: string; readonly status: string }> {
    return this.requestJson("POST", `/api/local/rooms/${roomId}/decision`, { body: input });
  }

  createRoom(input: { readonly title: string; readonly name: string; readonly invite?: string }): Promise<{ readonly roomId: string }> {
    return this.requestJson("POST", "/api/local/rooms", { body: input });
  }

  setViewing(roomId: string | null): Promise<unknown> {
    return this.requestJson("POST", "/api/local/notify/viewing", { body: { roomId } });
  }

  async uploadFile(roomId: string, bytes: Uint8Array, name: string): Promise<UploadedFileRef> {
    const qs = new URLSearchParams({ name }).toString();
    const response = await this.fetchFn(`${this.base}/api/local/rooms/${roomId}/files?${qs}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/octet-stream",
      },
      body: Buffer.from(bytes),
    });
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const message = typeof payload["error"] === "string" ? payload["error"] : `Upload failed (${response.status}).`;
      const code = typeof payload["code"] === "string" ? payload["code"] : undefined;
      throw new LocalApiClientError(response.status, message, code);
    }
    return payload as unknown as UploadedFileRef;
  }

  async fetchFile(roomId: string, sha256: string, signal?: AbortSignal): Promise<Uint8Array | null> {
    const response = await this.fetchFn(`${this.base}/api/local/rooms/${roomId}/files/${sha256}`, {
      method: "GET",
      redirect: "error",
      signal: signal ?? AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new LocalApiClientError(response.status, `Could not read file (${response.status}).`);
    return new Uint8Array(await response.arrayBuffer());
  }

  wantFile(roomId: string, sha256: string): Promise<unknown> {
    return this.requestJson("POST", `/api/local/rooms/${roomId}/files/${sha256}/want`);
  }

  async browserLink(roomId?: string): Promise<string> {
    const res = await this.requestJson<{ readonly url: string }>("POST", "/api/local/ticket");
    if (!roomId) return res.url;
    const url = new URL(res.url);
    url.pathname = `/r/${roomId}`;
    return url.href;
  }
}

export type { LocalEvent, LocalMessage };
