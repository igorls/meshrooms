import type { Signal } from '@angular/core';
import { deriveActivity, type ActivityRecord, type AgentActivity } from '@domain/browser/activity';
import { answeringOf } from '@domain/browser/agent-presence';
import {
  MESH_HEIGHT,
  MESH_WIDTH,
  meshCurve,
  type MeshLayout,
  type MeshMember,
  type MeshNode,
  type MeshPath,
  type MeshPoint,
} from '@domain/browser/mesh';
import type { BrowserDevice, BrowserMember } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import type { PresenceStore } from '../../../state/room/presence-store';
import type { MeshText } from './mesh-copy';

export type PeerPath = NonNullable<ReturnType<PresenceStore['paths']>>[string];
type CanonicalMessage =
  Parameters<typeof answeringOf>[1] extends ReadonlyMap<string, infer M> ? M : never;

export type MeshViewMode = 'agents' | 'links';

export interface MeshMessageInput {
  readonly id: string;
  readonly memberId: string;
  readonly at: number;
}

export interface MeshDialogData {
  readonly roomId?: string;
  readonly members?: Signal<readonly BrowserMember[]> | readonly BrowserMember[];
  readonly devices?: Signal<readonly BrowserDevice[]> | readonly BrowserDevice[];
  readonly memberId?: Signal<string | undefined> | string;
  readonly ownerId?: Signal<string | undefined> | string;
  readonly adminIds?: Signal<readonly string[]> | readonly string[];
  readonly activity?: Signal<Readonly<Record<string, ActivityRecord>>> | Readonly<Record<string, ActivityRecord>>;
  readonly connected?: Signal<readonly string[]> | readonly string[];
  readonly tasks?: Signal<readonly Task[]> | readonly Task[];
  readonly messages?: Signal<readonly MeshMessageInput[]> | readonly MeshMessageInput[];
  readonly olderAvailable?: Signal<boolean> | boolean;
  readonly connections?: boolean;
  readonly refreshPaths?: () => Promise<Readonly<Record<string, PeerPath>> | null>;
  readonly onMention?: (memberName: string) => void;
  readonly onDetails?: () => void;
}

export type MeshDialogResult =
  | { readonly action: 'mention'; readonly name: string }
  | { readonly action: 'details' };

export interface MeshNodeDisplay extends MeshNode {
  readonly harness?: string;
  readonly avatarHash: string | null;
  readonly point: MeshPoint;
  readonly index: number;
  readonly accessibleLabel: string;
  /** The label while the path tag is drawn on the node: the tag follows the name, as it reads on screen. */
  readonly accessibleLabelWithTag?: string;
  readonly pathTag?: string;
  readonly pathDescription?: string;
}

export interface MeshLegendEntry {
  readonly path: MeshPath;
  readonly label: string;
}

export interface MeshLineView {
  readonly key: string;
  readonly d: string;
  readonly kind: 'share' | 'operates' | 'live' | 'path';
  readonly path?: Exclude<MeshPath, 'none'>;
  readonly lit: boolean;
  readonly delayMs: number;
}

function peerPathRank(path: PeerPath): number {
  if (path === 'direct') return 0;
  if (path === 'turn') return 1;
  return 2;
}

export function formatMeshDuration(
  ms: number,
  t: Pick<MeshText, 'durationJustNow' | 'durationMinutes' | 'durationHours' | 'durationDays'>,
  format: (template: string, params: Record<string, string | number>) => string
): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return t.durationJustNow;
  if (minutes < 60) return format(t.durationMinutes, { n: minutes });
  if (minutes < 48 * 60) return format(t.durationHours, { n: Math.floor(minutes / 60) });
  return format(t.durationDays, { n: Math.floor(minutes / 1440) });
}

export interface StageLayout extends MeshLayout {
  height: number;
  separators: number[];
}

/** Positions are normalized to the SVG view box. Each operator gets enough
 * rows for their agents, independent of the number of other people present. */
export function stageLayout(members: readonly MeshMember[], width: number, mode: MeshViewMode, self?: string): StageLayout {
  const points = new Map<string, MeshPoint>();
  const operates: MeshLayout['operates'] = [];
  const separators: number[] = [];
  const mobile = width <= 520;
  const peers = members.filter(m => m.id !== self);
  const center = members.find(m => m.id === self);
  if (mode === 'links' && center) {
    points.set(center.id, { x: MESH_WIDTH / 2, y: MESH_HEIGHT / 2 });
    const ring = !mobile && peers.length <= 12;
    const height = ring ? 424 : Math.max(260, Math.ceil(peers.length / 2) * 106);
    peers.forEach((m, i) => {
      const angle = (2 * Math.PI * i) / peers.length - Math.PI / 2;
      const side = i % 2;
      const count = Math.ceil((peers.length - side) / 2);
      points.set(m.id, ring ? {
        x: 360 + 278 * Math.cos(angle), y: 215 + 155 * Math.sin(angle),
      } : {
        x: side ? 598 : 122, y: (Math.floor(i / 2) + 0.45) * MESH_HEIGHT / count,
      });
    });
    return { points, operates, shares: [], height, separators };
  }

  const people = new Map(members.filter(m => m.role === 'human').map(m => [m.id, [] as MeshMember[]]));
  const unassigned: MeshMember[] = [];
  for (const m of members) {
    if (m.role !== 'agent') continue;
    const team = m.operatorId && people.get(m.operatorId);
    if (team) team.push(m);
    else unassigned.push(m);
  }
  const columns = Math.max(1, Math.min(4, Math.floor((width - 94) / 118)));
  const teams = [...people].filter(([, team]) => team.length);
  const others = members.filter(m => people.get(m.id)?.length === 0);
  const bands = teams.map(([owner, team]) => ({ owner, team, cols: columns }));
  for (const group of [others, unassigned]) {
    if (group.length) bands.push({ owner: '', team: group, cols: columns + 1 });
  }
  const total = Math.max(1, bands.reduce((n, b) => n + Math.ceil(b.team.length / b.cols), 0));
  const height = Math.max(196, total * (mobile ? 104 : 114));
  let first = 0;
  for (const { owner, team, cols } of bands) {
    const rows = Math.ceil(team.length / cols);
    if (first) separators.push(first * MESH_HEIGHT / total);
    if (owner) points.set(owner, {
      x: mobile ? 108 : 78, y: (first + rows / 2) * MESH_HEIGHT / total,
    });
    team.forEach((agent, i) => {
      const row = Math.floor(i / cols);
      const size = Math.min(cols, team.length - row * cols);
      const left = owner ? (mobile ? 235 : 160) : 0;
      const x = left + (MESH_WIDTH - left) * ((i % cols) + 0.5) / size;
      const y = (first + row + (owner ? 0.55 : 0.5)) * MESH_HEIGHT / total;
      points.set(agent.id, { x, y });
      if (owner) operates.push({ from: owner, to: agent.id });
    });
    first += rows;
  }
  return { points, operates, shares: [], height, separators };
}

export function buildMeshDisplayNodes(input: {
  readonly members: readonly BrowserMember[];
  readonly devices: readonly BrowserDevice[];
  readonly memberId: string | undefined;
  readonly ownerId: string | undefined;
  readonly adminIds?: readonly string[];
  readonly activity: Readonly<Record<string, ActivityRecord>>;
  readonly connected: readonly string[];
  readonly paths: Readonly<Record<string, PeerPath>> | null;
  readonly tasks: readonly Task[];
  readonly messages: readonly MeshMessageInput[];
  readonly olderAvailable: boolean;
  readonly now: number;
  readonly stageWidthPx: number;
  readonly mode?: MeshViewMode;
  readonly text: MeshText;
  readonly format: (template: string, params: Record<string, string | number>) => string;
  readonly plural: (
    forms: { readonly '=0'?: string; readonly one?: string; readonly many?: string; readonly other: string },
    count: number
  ) => string;
  readonly formatList: (items: readonly string[]) => string;
}): { readonly nodes: readonly MeshNodeDisplay[]; readonly layout: StageLayout } {
  const t = input.text;
  const connSet = new Set(input.connected);
  const nameMap = new Map(input.members.map(m => [m.id, m.name]));
  const lastWrote = new Map<string, number>();
  const canonicalMsgMap = new Map<string, CanonicalMessage>();

  for (const m of input.messages) {
    lastWrote.set(m.memberId, Math.max(lastWrote.get(m.memberId) ?? 0, m.at));
    canonicalMsgMap.set(m.id, {
      packet: {
        body: { memberId: m.memberId, at: m.at },
      },
    } as CanonicalMessage);
  }

  const activities = new Map<string, AgentActivity>();
  for (const member of input.members) {
    if (member.role !== 'agent') continue;
    const connectedDevs = input.devices.filter(d => d.memberId === member.id && connSet.has(d.id));
    if (connectedDevs.length > 0) {
      activities.set(
        member.id,
        deriveActivity(connectedDevs.map(d => input.activity[d.id]), true, input.now)
      );
    } else if (
      Object.prototype.hasOwnProperty.call(input.activity, member.id) &&
      (input.devices.every(d => d.memberId !== member.id) || connSet.has(member.id))
    ) {
      activities.set(member.id, deriveActivity([input.activity[member.id]], true, input.now));
    } else {
      const memberDevs = input.devices.filter(d => d.memberId === member.id);
      const onlineAtService = memberDevs.some(d => Boolean((d as { session?: string; online?: boolean }).online || (d as { session?: string }).session));
      activities.set(member.id, deriveActivity([], false, input.now, onlineAtService));
    }
  }

  const pathTo = (memberId: string, offline: boolean): MeshPath | undefined => {
    if (!input.paths) return undefined;
    const pathsMap = input.paths;
    const found = input.devices
      .filter(d => d.memberId === memberId)
      .map(d => (Object.prototype.hasOwnProperty.call(pathsMap, d.id) ? pathsMap[d.id] : undefined))
      .filter((p): p is PeerPath => !!p)
      .sort((a, b) => peerPathRank(a) - peerPathRank(b))
      .at(0);
    return !found || (offline && found === 'relay') ? 'none' : found;
  };

  const layout = stageLayout(input.members.map(m => ({
    id: m.id, role: m.role ?? 'human', operatorId: m.operatorId,
  })), input.stageWidthPx, input.mode ?? 'agents', input.memberId);

  const nodes: MeshNodeDisplay[] = [];
  input.members.forEach((member, index) => {
    const point = layout.points.get(member.id);
    if (!point) return;

    const you = member.id === input.memberId;
    const role: 'human' | 'agent' = member.role === 'agent' ? 'agent' : 'human';
    let kind: string;
    let doing: string;
    let state: MeshNode['state'];
    let quiet: boolean | undefined;
    let answering: string[] = [];
    let path: MeshPath | undefined;

    if (role === 'human') {
      const devCount = input.devices.filter(d => d.memberId === member.id).length;
      const parts = [t.kindPerson];
      if (member.id === input.ownerId) parts.push(t.kindHost);
      else if (input.adminIds?.includes(member.id)) parts.push(t.kindAdmin);
      if (devCount > 1) parts.push(input.plural(t.kindDevices, devCount));
      kind = parts.join(' · ');

      const at = lastWrote.get(member.id);
      if (at) {
        doing =
          input.now - at < 60_000
            ? t.wroteJustNow
            : input.format(t.lastWrote, {
                duration: formatMeshDuration(input.now - at, t, input.format),
              });
      } else {
        doing = input.olderAvailable ? t.notWrittenLoaded : t.notWrittenYet;
      }
      if (!you) {
        path = pathTo(member.id, false);
      }
    } else {
      const a = activities.get(member.id) ?? { state: 'offline' as const };
      state = a.state;
      quiet = a.state !== 'offline' && a.state !== 'online' && a.state !== 'relay' && a.quiet !== undefined;
      answering = answeringOf(a, canonicalMsgMap);
      path = pathTo(member.id, a.state === 'offline');

      const runtime =
        [
          member.harness,
          member.model,
          member.reasoningEffort && `Reasoning effort: ${member.reasoningEffort}`,
          member.serviceTier && `Service tier: ${member.serviceTier}`,
        ]
          .filter(Boolean)
          .join(' · ') || 'agent';
      const operator = !member.operatorId
        ? t.nobodyHere
        : member.operatorId === input.memberId
          ? t.you
          : (nameMap.get(member.operatorId) ?? t.nobodyHere);
      kind = input.format(t.kindAgent, { runtime, operator });

      doing = describeActivity(a, {
        now: input.now,
        tasks: input.tasks,
        viewerId: input.memberId,
        nameOf: id => nameMap.get(id) ?? t.nobodyHere,
        answeringIds: answering,
        text: t,
        format: input.format,
        formatList: input.formatList,
      });
    }

    const accessibleName = you ? `${t.youBadge} · ${member.name}` : member.name;
    const pathDescription = path ? t.pathText[path] : undefined;
    const pathTag = path && path !== 'none' ? t.pathTag[path] : undefined;
    const described = `${kind}. ${doing}${pathDescription ? `. ${pathDescription}` : ''}`;
    const accessibleLabel = `${accessibleName}. ${described}`;
    const accessibleLabelWithTag = pathTag
      ? `${you ? `${t.youBadge} ${pathTag} · ${member.name}` : `${member.name} ${pathTag}`}. ${described}`
      : undefined;

    nodes.push({
      id: member.id,
      name: member.name,
      harness: member.harness,
      role,
      ...(member.operatorId ? { operatorId: member.operatorId } : {}),
      ...(state ? { state } : {}),
      ...(quiet ? { quiet } : {}),
      kind,
      doing,
      answering,
      ...(you ? { you } : {}),
      ...(path ? { path } : {}),
      avatarHash: member.avatar ?? null,
      point,
      index,
      accessibleLabel,
      ...(accessibleLabelWithTag ? { accessibleLabelWithTag } : {}),
      ...(pathTag ? { pathTag } : {}),
      ...(pathDescription ? { pathDescription } : {}),
    });
  });

  return { nodes, layout };
}

function describeActivity(
  a: AgentActivity,
  ctx: {
    readonly now: number;
    readonly tasks: readonly Task[];
    readonly viewerId: string | undefined;
    readonly nameOf: (id: string) => string;
    readonly answeringIds: readonly string[];
    readonly text: MeshText;
    readonly format: (template: string, params: Record<string, string | number>) => string;
    readonly formatList: (items: readonly string[]) => string;
  }
): string {
  if (a.state === 'offline') return ctx.text.activityOffline;
  if (a.state === 'relay') return ctx.text.activityRelay;
  if (a.state === 'online') return ctx.text.activityOnline;
  const dur = formatMeshDuration(
    a.quiet !== undefined ? a.quiet : ctx.now - a.since,
    ctx.text,
    ctx.format
  );
  if (a.quiet !== undefined) {
    return ctx.format(ctx.text.activityNoCheckInFor, {
      state: a.state === 'idle' ? ctx.text.activityNotListening : ctx.text.activityBusy,
      duration: dur,
    });
  }
  if (a.state === 'idle') return ctx.format(ctx.text.activityIdle, { duration: dur });

  const task = a.on.tasks?.map(id => ctx.tasks.find(t => t.id === id)).find(Boolean);
  if (task) {
    return `${ctx.format(ctx.text.workingOnText, { title: task.title })} · ${dur}`;
  }

  const authors = [
    ...new Set(ctx.answeringIds.map(id => (id === ctx.viewerId ? ctx.text.you : ctx.nameOf(id)))),
  ];
  if (authors.length > 0) {
    return `${ctx.format(ctx.text.replyingToText, { who: ctx.formatList(authors) })} · ${dur}`;
  }
  return ctx.format(ctx.text.activityWorking, { duration: dur });
}

export function buildCurvePath(a: MeshPoint, b: MeshPoint): string {
  return meshCurve(a, b);
}

export { MESH_HEIGHT, MESH_WIDTH };
