import type { Signal } from '@angular/core';
import { deriveActivity, type ActivityRecord, type AgentActivity } from '@domain/browser/activity';
import { answeringOf } from '@domain/browser/agent-presence';
import {
  MESH_HEIGHT,
  MESH_WIDTH,
  meshCurve,
  meshLayout,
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

const NARROW_STAGE_MAX_PX = 520;
const MIN_TOUCH_TARGET_PX = 44;
const PERSON_FOOTPRINT_PX = { width: 64, height: 70 } as const;
const AGENT_FOOTPRINT_PX = { width: MIN_TOUCH_TARGET_PX + 4, height: MIN_TOUCH_TARGET_PX + 4 } as const;
const NARROW_MARGIN_X = 56;
const NARROW_MARGIN_TOP = 64;
const NARROW_MARGIN_BOTTOM = 72;

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function peerPathRank(path: PeerPath): number {
  if (path === 'direct') return 0;
  if (path === 'turn') return 1;
  return 2;
}

function nodeFootprintPx(member: MeshMember): { readonly width: number; readonly height: number } {
  return member.role === 'human' ? PERSON_FOOTPRINT_PX : AGENT_FOOTPRINT_PX;
}

/**
 * Deterministic minimum-separation pass for narrow stages (<= 520px, P-20) so 44px touch targets
 * and person labels do not overlap on a 354px phone stage. No physics, no randomness.
 */
export function applyNarrowStageSeparation(
  baseLayout: MeshLayout,
  members: readonly MeshMember[],
  stageWidthPx: number
): MeshLayout {
  if (stageWidthPx <= 0 || stageWidthPx > NARROW_STAGE_MAX_PX || members.length < 2) {
    return baseLayout;
  }

  const pxToVb = MESH_WIDTH / stageWidthPx;
  const points = new Map<string, MeshPoint>();
  for (const [id, pt] of baseLayout.points) {
    points.set(id, { x: pt.x, y: pt.y });
  }

  for (let pass = 0; pass < 90; pass++) {
    let moved = false;
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const a = members[i];
        const b = members[j];
        const pa = points.get(a.id);
        const pb = points.get(b.id);
        if (!pa || !pb) continue;

        const fa = nodeFootprintPx(a);
        const fb = nodeFootprintPx(b);
        const reqX = Math.min(180, ((fa.width + fb.width) / 2 + 4) * pxToVb);
        const reqY = Math.min(170, ((fa.height + fb.height) / 2 + 4) * pxToVb);

        let dx = pb.x - pa.x;
        let dy = pb.y - pa.y;
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);
        if (absX >= reqX - 0.5 || absY >= reqY - 0.5) continue;

        const overlapX = reqX - absX;
        const overlapY = reqY - absY;

        // Humans stay slightly steadier than agents so operator clusters keep their structure.
        const weightA = a.role === 'human' && b.role === 'agent' ? 0.2 : a.role === b.role ? 0.5 : 0.8;
        const weightB = 1 - weightA;

        let pushX = 0;
        let pushY = 0;
        if (absX < 0.01 && absY < 0.01) {
          const angle = i * 2.39996 + j;
          dx = Math.cos(angle);
          dy = Math.sin(angle);
          pushX = dx * reqX;
          pushY = dy * reqY * 0.25;
        } else if (overlapX <= overlapY) {
          const signX = dx === 0 ? (i % 2 === 0 ? 1 : -1) : Math.sign(dx);
          pushX = signX * overlapX;
        } else {
          const signY = dy === 0 ? (i % 2 === 0 ? 1 : -1) : Math.sign(dy);
          pushY = signY * overlapY;
        }

        points.set(a.id, {
          x: clamp(pa.x - pushX * weightA, NARROW_MARGIN_X, MESH_WIDTH - NARROW_MARGIN_X),
          y: clamp(pa.y - pushY * weightA, NARROW_MARGIN_TOP, MESH_HEIGHT - NARROW_MARGIN_BOTTOM),
        });
        points.set(b.id, {
          x: clamp(pb.x + pushX * weightB, NARROW_MARGIN_X, MESH_WIDTH - NARROW_MARGIN_X),
          y: clamp(pb.y + pushY * weightB, NARROW_MARGIN_TOP, MESH_HEIGHT - NARROW_MARGIN_BOTTOM),
        });
        moved = true;
      }
    }
    if (!moved) break;
  }

  for (const [id, pt] of points) {
    points.set(id, { x: Math.round(pt.x), y: Math.round(pt.y) });
  }

  return {
    points,
    operates: baseLayout.operates,
    shares: baseLayout.shares,
  };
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

export function buildMeshDisplayNodes(input: {
  readonly members: readonly BrowserMember[];
  readonly devices: readonly BrowserDevice[];
  readonly memberId: string | undefined;
  readonly ownerId: string | undefined;
  readonly activity: Readonly<Record<string, ActivityRecord>>;
  readonly connected: readonly string[];
  readonly paths: Readonly<Record<string, PeerPath>> | null;
  readonly tasks: readonly Task[];
  readonly messages: readonly MeshMessageInput[];
  readonly olderAvailable: boolean;
  readonly now: number;
  readonly stageWidthPx: number;
  readonly text: MeshText;
  readonly format: (template: string, params: Record<string, string | number>) => string;
  readonly plural: (
    forms: { readonly '=0'?: string; readonly one?: string; readonly many?: string; readonly other: string },
    count: number
  ) => string;
  readonly formatList: (items: readonly string[]) => string;
}): { readonly nodes: readonly MeshNodeDisplay[]; readonly layout: MeshLayout } {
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

  const rawLayout = meshLayout(
    input.members.map(m => ({
      id: m.id,
      role: m.role ?? 'human',
      ...(m.operatorId ? { operatorId: m.operatorId } : {}),
    }))
  );
  const layout = applyNarrowStageSeparation(
    rawLayout,
    input.members.map(m => ({
      id: m.id,
      role: m.role ?? 'human',
      ...(m.operatorId ? { operatorId: m.operatorId } : {}),
    })),
    input.stageWidthPx
  );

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
