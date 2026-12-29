import { Listbox, Option } from '@angular/aria/listbox';
import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import {
  PROMPT_HARNESS_META,
  agentPrompt,
  defaultAgentName,
  isLinkOnlyHarness,
  type PromptHarness,
} from '@domain/browser/agent-prompt';
import { AGENT_LINK_TTL, agentLinkState, inviteSteps } from '@domain/browser/invite-state';
import type { AgentHandoff, AgentInvite as ProtocolAgentInvite, BrowserMember } from '@domain/browser/protocol';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Clock } from '../../../platform/clock';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { Formatters } from '../../../platform/i18n/formatters';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor } from '../../../ui/agent-mark/agent-marks';
import { Button } from '../../../ui/button/button';
import { CheckboxRow } from '../../../ui/checkbox-row/checkbox-row';
import { Field } from '../../../ui/field/field';
import { Icon } from '../../../ui/icon/icon';
import { Notice } from '../../../ui/notice/notice';
import { RichText } from '../../../ui/rich-text/rich-text';
import { Steps } from '../../../ui/steps/steps';
import type { StepItem } from '../../../ui/steps/steps.model';
import { InviteCopy } from './invite-copy';
import type { AgentInviteLink, InviteAgentSeat, ReplaceAgentTarget } from './invite.model';
import { PromptCard } from './prompt-card';

/** A link secret has its shape: 43 base64url characters (32 bytes). */
export function isLinkSecret(joinKey: unknown): joinKey is string {
  return typeof joinKey === 'string' && /^[A-Za-z0-9_-]{43}$/.test(joinKey);
}

/**
 * The fragment of an agent connect link: the token, `k=` the link secret, then `h=` the host pin when it has its shape
 * (32 to 64 hex characters). Every part is encoded, so a value cannot carry an `&` or `=` that would add or repeat a
 * parameter. A link without its secret is never made: the agent could not prove its key, and the room service would
 * be left to vouch for it. So a missing or malformed secret throws rather than being left out.
 */
export function agentLinkFragment(token: string, joinKey: unknown, pin: unknown): string {
  if (!isLinkSecret(joinKey)) throw new Error('An agent link needs its link secret.');
  return [
    encodeURIComponent(token),
    `k=${encodeURIComponent(joinKey)}`,
    ...(typeof pin === 'string' && /^[0-9a-f]{32,64}$/.test(pin) ? [`h=${encodeURIComponent(pin)}`] : []),
  ].join('&');
}

@Component({
  selector: 'mr-agent-invite',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Listbox, Option, AgentMark, Button, CheckboxRow, Field, Icon, Notice, RichText, Steps, PromptCard],
  templateUrl: './agent-invite.html',
  styleUrl: './agent-invite.css',
})
export class AgentInvite {
  private readonly doc = inject(DOCUMENT);
  private readonly plane = inject(DATA_PLANE);
  private readonly clock = inject(Clock);
  private readonly prefs = inject(PrefsStore);
  private readonly formatters = inject(Formatters);
  private readonly copy = inject(InviteCopy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly destroyRef = inject(DestroyRef);

  readonly roomId = input.required<string>();
  readonly roomTitle = input.required<string>();
  readonly roomOrigin = input.required<string>();
  readonly isLocal = input<boolean>(false);
  readonly host = input<boolean>(false);
  readonly viewerMemberId = input<string | undefined>(undefined);
  readonly agentVersion = input.required<string>();
  /** The host device's pin the link carries (`&h=`), so the agent checks the room's roster against it. */
  readonly hostPin = input<string | undefined>(undefined);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly agentInvites = input<readonly ProtocolAgentInvite[]>([]);
  readonly handoffs = input<readonly AgentHandoff[]>([]);
  /**
   * Replace agent: the link hands this agent's place to the agent app that uses it. The name is the agent's own, and the
   * link counts as used once the room reports a handoff for it that it hadn't before.
   */
  readonly replace = input<ReplaceAgentTarget | undefined>(undefined);
  /** This is the host: it ticks whether the agent gets the room's documents and canvas, where not everyone does. */
  readonly offerShare = input<boolean>(false);
  /** Likewise the room's earlier messages, tasks and decisions. */
  readonly offerHistory = input<boolean>(false);

  readonly openLocalAgents = output();
  readonly done = output();
  readonly notice = output<string>();
  /** The link being followed, for the masthead's room map; null when there is none. */
  readonly seat = output<InviteAgentSeat | null>();

  protected readonly text = this.copy.text;
  protected readonly common = this.copy.common;

  protected readonly harness = signal<PromptHarness>(this.prefs.inviteHarness());
  protected readonly agentName = signal('');
  /** Unticked by default: the agent gets the room's documents and canvas only if the host ticks it. */
  protected readonly shareWorkspace = signal(false);
  /** Unticked whatever the room's setting: a long history costs tokens and goes to the agent's AI provider. */
  protected readonly shareHistory = signal(false);
  protected readonly creating = signal(false);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly link = signal<AgentInviteLink | null>(null);
  protected readonly copied = signal<'prompt' | 'link' | null>(null);
  protected readonly cancelling = signal(false);
  private readonly seenListed = signal(false);
  /** Handoffs the room had reported when the replacement link was made: a new one is this link's. */
  private readonly handoffsBefore = signal<ReadonlySet<string>>(new Set());

  private joinedAnnounced = false;

  protected readonly harnessOptions = computed(() => {
    const a = this.text().agent;
    return PROMPT_HARNESS_META.map(meta => {
      const mark = agentMarkFor(meta.id);
      return {
        id: meta.id,
        label: meta.id === 'other' ? a.otherHarnessLabel : meta.label,
        mark,
        // A known app with no brand mark (Muse) shows its badge letter in the mark's place; "Something else" stays text.
        letter: mark || meta.id === 'other' ? null : meta.badge,
      };
    });
  });

  protected readonly selectedHarnesses = computed<PromptHarness[]>(() => [this.harness()]);
  protected readonly linkOnly = computed(() => isLinkOnlyHarness(this.harness()));
  protected readonly defaultName = computed(() => defaultAgentName(this.harness()));

  protected readonly listedInvite = computed(() => {
    const current = this.link();
    if (!current) return undefined;
    const replace = this.replace();
    return this.agentInvites().find(i =>
      replace ? i.replaceMemberId === replace.memberId : !i.replaceMemberId && i.name === current.name
    );
  });

  protected readonly joinedMember = computed(() => {
    const current = this.link();
    const viewer = this.viewerMemberId();
    if (!current) return undefined;
    const replace = this.replace();
    if (replace) {
      const before = this.handoffsBefore();
      const handedOn = this.handoffs().some(h => h.memberId === replace.memberId && !before.has(h.id));
      return handedOn ? this.members().find(m => m.id === replace.memberId) : undefined;
    }
    return this.members().find(
      m => m.role === 'agent' && m.name === current.name && (!viewer || m.operatorId === viewer)
    );
  });

  protected readonly expiresAt = computed(() => {
    const current = this.link();
    if (!current) return undefined;
    return this.listedInvite()?.expiresAt ?? current.expiresAt;
  });

  protected readonly displayExpiresAt = computed(() => {
    const current = this.link();
    if (!current) return undefined;
    return this.expiresAt() ?? current.createdAt + AGENT_LINK_TTL;
  });

  protected readonly linkState = computed(() => {
    const current = this.link();
    if (!current) return 'open' as const;
    const listed = !!this.listedInvite();
    return agentLinkState({
      createdAt: current.createdAt,
      expiresAt: this.expiresAt(),
      listed,
      joined: !!this.joinedMember(),
      wasUsed: this.seenListed() && !listed,
      now: this.clock.second(),
    });
  });

  protected readonly doesPrimaryText = computed(() => {
    const a = this.text().agent;
    const replace = this.replace();
    if (replace) {
      const r = this.text().replace;
      return this.copy.format(this.linkOnly() ? r.doesTakeOver : r.doesTakeOverGuide, { name: replace.name });
    }
    const trimmed = this.agentName().trim();
    if (this.linkOnly()) {
      return trimmed ? this.copy.format(a.doesJoinNamed, { name: trimmed }) : a.doesJoin;
    }
    return trimmed ? this.copy.format(a.doesReadGuideNamed, { name: trimmed }) : a.doesReadGuide;
  });

  protected readonly leftoverNotice = computed(() => {
    const a = this.text().agent;
    const now = this.clock.minute();
    const replace = this.replace();
    const invites = this.agentInvites().filter(
      i => i.expiresAt > now && (replace ? i.replaceMemberId === replace.memberId : !i.replaceMemberId)
    );
    const latest = invites.at(-1);
    if (!latest) return null;
    const time = this.formatters.current().time.format(latest.expiresAt);
    const tpl = this.linkOnly() ? a.leftoverLink : a.leftoverPrompt;
    return this.copy.format(tpl, { name: latest.name, time });
  });

  /** Replace agent's own copy, where it differs from connecting a new agent. */
  protected readonly replaceText = computed(() => (this.replace() ? this.text().replace : null));

  protected readonly replaceLead = computed(() => {
    const replace = this.replace();
    return replace ? this.copy.format(this.text().replace.lead, { name: replace.name }) : null;
  });

  protected readonly doesLastText = computed(() => {
    const replace = this.replace();
    return replace
      ? this.copy.format(this.text().replace.doesOldStops, { name: replace.name })
      : this.text().agent.doesRemove;
  });

  protected readonly joinedHeading = computed(() =>
    this.copy.format((this.replaceText() ?? this.text().agent).joinedHeading, {
      name: this.link()?.name ?? this.text().agent.agentFallback,
    })
  );

  protected readonly joinedMeta = computed(() => {
    const id = this.link()?.harness ?? this.harness();
    const meta = PROMPT_HARNESS_META.find(m => m.id === id);
    return this.copy.format(this.text().agent.joinedMeta, {
      harness: meta && meta.id !== 'other' ? meta.label : this.text().agent.otherHarnessLabel,
    });
  });

  protected readonly joinedNoteText = computed(() =>
    this.copy.format((this.replaceText() ?? this.text().agent).joinedNote, {
      name: this.link()?.name ?? this.text().agent.agentFallback,
    })
  );

  protected readonly expiredErrorText = computed(() => {
    const a = this.text().agent;
    const tpl = this.linkOnly() ? a.expiredLinkError : a.expiredPromptError;
    return this.copy.format(tpl, { name: this.link()?.name ?? a.agentFallback });
  });

  protected readonly usedGuestText = computed(() =>
    this.copy.format((this.replaceText() ?? this.text().agent).usedGuestNote, {
      name: this.link()?.name ?? this.text().agent.agentFallback,
    })
  );

  protected readonly primaryCopyLabel = computed(() => {
    const a = this.text().agent;
    const name = this.link()?.name ?? a.agentFallback;
    const id = this.link()?.harness ?? this.harness();
    const meta = PROMPT_HARNESS_META.find(m => m.id === id);
    const harnessLabel = meta && meta.id !== 'other' ? meta.label : a.step1DefaultHarness;
    if (this.linkOnly()) {
      return this.copied() === 'link'
        ? this.copy.format(a.copyLinkCopied, { harness: harnessLabel })
        : this.copy.format(a.copyLinkAction, { name });
    }
    if (this.copied() === 'prompt') {
      return this.copy.format(a.copyPromptCopied, { name });
    }
    if (this.copied() === 'link') {
      return a.copyAgain;
    }
    return this.copy.format(a.copyPromptAction, { name });
  });

  protected readonly copyPromptLinkLabel = computed(() =>
    this.copy.format(this.text().agent.copyPromptLinkCopied, {
      name: this.link()?.name ?? this.text().agent.agentFallback,
    })
  );

  protected readonly progressSteps = computed<readonly StepItem[]>(() => {
    const a = this.text().agent;
    const current = this.link();
    if (!current) return [];
    const state = this.linkState();
    const [s1, s2, s3] = inviteSteps(state, !!this.copied());
    const step3 = this.replaceText() ?? a;
    const only = isLinkOnlyHarness(current.harness);
    const meta = PROMPT_HARNESS_META.find(m => m.id === current.harness);
    const harnessLabel = meta && meta.id !== 'other' ? meta.label : a.step1DefaultHarness;

    return [
      {
        status: s1,
        label: only
          ? this.copy.format(a.step1Link, { harness: harnessLabel })
          : this.copy.format(a.step1Prompt, { name: current.name }),
        note: s1 === 'done' ? a.step1Done : a.step1Todo,
      },
      {
        status: s2,
        label:
          state === 'expired'
            ? this.copy.format(a.step2Expired, { name: current.name })
            : only
              ? this.copy.format(a.step2Link, { name: current.name })
              : this.copy.format(a.step2Prompt, { name: current.name }),
        note: s2 === 'bad' ? a.step2Bad : s2 === 'now' ? a.step2Now : s2 === 'done' ? a.step2Done : undefined,
      },
      {
        status: s3,
        label:
          state === 'used'
            ? this.copy.format(step3.step3Used, { name: current.name })
            : s3 === 'now'
              ? this.copy.format(a.step3Connecting, { name: current.name })
              : this.copy.format(step3.step3Join, { name: current.name }),
        note: s3 === 'done' ? a.step3Done : s3 === 'now' && !this.host() ? a.step3NeedsHost : undefined,
      },
    ];
  });

  constructor() {
    let releaseClock: (() => void) | undefined;

    effect(() => {
      const current = this.link();
      const state = this.linkState();
      this.seat.emit(current ? { name: current.name, joined: state === 'joined' } : null);
    });

    effect(() => {
      if (this.listedInvite()) {
        this.seenListed.set(true);
      }
      const current = this.link();
      const state = this.linkState();
      if (!current || state === 'joined' || state === 'expired') {
        releaseClock?.();
        releaseClock = undefined;
      } else if (!releaseClock) {
        releaseClock = this.clock.acquireSecond();
      }

      if (current && (state === 'used' || state === 'joined' || state === 'expired')) {
        if (current.prompt !== undefined || current.url !== undefined) {
          this.link.set({ ...current, prompt: undefined, url: undefined });
        }
      }

      if (current && state === 'joined' && !this.joinedAnnounced) {
        this.joinedAnnounced = true;
        this.notice.emit(
          this.copy.format((this.replaceText() ?? this.text().agent).joinedNotice, { name: current.name })
        );
      }
    });

    this.destroyRef.onDestroy(() => {
      releaseClock?.();
    });
  }

  protected onHarnessSelect(values: readonly PromptHarness[]): void {
    const next = values.at(0);
    if (!next || next === this.harness()) return;
    this.harness.set(next);
    this.prefs.setInviteHarness(next);
  }

  protected onNameInput(event: Event): void {
    const target = event.target as HTMLInputElement;
    this.agentName.set(target.value);
  }

  protected async create(event: Event): Promise<void> {
    event.preventDefault();
    if (this.creating()) return;
    const chosenHarness = this.harness();
    const replace = this.replace();
    const chosenName = replace
      ? replace.name
      : (this.agentName().trim() || defaultAgentName(chosenHarness) || this.text().agent.agentFallback).trim();
    const only = isLinkOnlyHarness(chosenHarness);

    this.creating.set(true);
    this.errorMessage.set(null);
    this.joinedAnnounced = false;
    this.seenListed.set(false);
    this.handoffsBefore.set(new Set(this.handoffs().map(h => h.id)));
    try {
      const answer = (await this.plane.command(
        this.roomId(),
        'agent-invite',
        replace
          ? { replaceMemberId: replace.memberId }
          : {
              name: chosenName,
              ...(this.offerShare() && this.shareWorkspace() ? { shareWorkspace: true } : {}),
              ...(this.offerHistory() && this.shareHistory() ? { shareHistory: true } : {}),
            }
      )) as unknown as { readonly token?: string; readonly joinKey?: string };
      const token = answer.token;
      // No link is shown without its secret: when no key came back (this device's engine was not there to make one),
      // the dialog says it could not make the link.
      if (!token || !isLinkSecret(answer.joinKey)) throw new Error(this.text().agent.makeLinkError);

      // After the token, what only the link carries: the secret the agent proves its key with (`k=`, made on this
      // device; the source drops any the service's answer holds) and the host's pin (`h=`). Neither goes to the room
      // service. Each part is checked for its shape and encoded, so none can add a parameter of its own.
      const fragment = agentLinkFragment(token, answer.joinKey, this.hostPin());
      const url = `${this.roomOrigin()}/agent/${encodeURIComponent(this.roomId())}#${fragment}`;
      const prompt = only
        ? undefined
        : agentPrompt({
            origin: this.roomOrigin(),
            roomId: this.roomId(),
            link: url,
            name: chosenName,
            version: this.agentVersion(),
            harness: chosenHarness,
          });
      const previewSource = only ? url : (prompt ?? url);
      const preview = previewSource.length > 140 ? `${previewSource.slice(0, 140)}…` : previewSource;
      const now = Date.now();
      this.copied.set(null);
      this.link.set({
        name: chosenName,
        harness: chosenHarness,
        createdAt: now,
        prompt,
        url,
        preview,
      });
    } catch (err) {
      const fallback = this.text().agent.makeLinkError;
      this.errorMessage.set(this.errorCopy.messageFor(err, fallback));
    } finally {
      this.creating.set(false);
    }
  }

  protected async copySecret(): Promise<void> {
    const current = this.link();
    if (!current) return;
    const only = isLinkOnlyHarness(current.harness);
    const payload = only ? current.url : current.prompt;
    if (!payload) return;
    await this.writeClipboard(
      payload,
      only ? 'link' : 'prompt',
      only ? this.text().agent.copiedLinkStatus : this.text().agent.copiedPromptStatus,
      only ? this.text().agent.copyLinkFailed : this.text().agent.copyPromptFailed
    );
  }

  protected async copyRawLink(): Promise<void> {
    const url = this.link()?.url;
    if (!url) return;
    await this.writeClipboard(
      url,
      'link',
      this.text().agent.copiedLinkStatus,
      this.text().agent.copyLinkFailed
    );
  }

  /** Replace agent: ends the unused replacement link; the agent stays as it is. */
  protected async cancelReplacement(): Promise<void> {
    const replace = this.replace();
    if (!replace || this.cancelling()) return;
    this.cancelling.set(true);
    try {
      await this.plane.command(this.roomId(), 'agent-invite', { replaceMemberId: replace.memberId, cancel: true });
      this.reset();
      this.notice.emit(this.copy.format(this.text().replace.cancelledNotice, { name: replace.name }));
    } catch (err) {
      this.notice.emit(this.errorCopy.messageFor(err, this.text().replace.cancelError));
    } finally {
      this.cancelling.set(false);
    }
  }

  protected reset(): void {
    this.link.set(null);
    this.copied.set(null);
    this.errorMessage.set(null);
    this.seenListed.set(false);
    this.joinedAnnounced = false;
  }

  private async writeClipboard(
    value: string,
    kind: 'prompt' | 'link',
    successNotice: string,
    failedNotice: string
  ): Promise<void> {
    try {
      const nav = this.doc.defaultView?.navigator;
      if (!nav) throw new Error('clipboard_unavailable');
      await nav.clipboard.writeText(value);
      this.copied.set(kind);
      this.notice.emit(successNotice);
    } catch {
      this.notice.emit(failedNotice);
    }
  }
}
