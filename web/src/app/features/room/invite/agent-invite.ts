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
import type { AgentInvite as ProtocolAgentInvite, BrowserMember } from '@domain/browser/protocol';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Clock } from '../../../platform/clock';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { Formatters } from '../../../platform/i18n/formatters';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { Button } from '../../../ui/button/button';
import { Field } from '../../../ui/field/field';
import { Icon } from '../../../ui/icon/icon';
import { Notice } from '../../../ui/notice/notice';
import { RichText } from '../../../ui/rich-text/rich-text';
import { Steps } from '../../../ui/steps/steps';
import type { StepItem } from '../../../ui/steps/steps.model';
import { InviteCopy } from './invite-copy';
import type { AgentInviteLink, InviteAgentSeat } from './invite.model';
import { PromptCard } from './prompt-card';

@Component({
  selector: 'mr-agent-invite',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Listbox, Option, Button, Field, Icon, Notice, RichText, Steps, PromptCard],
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
  readonly members = input<readonly BrowserMember[]>([]);
  readonly agentInvites = input<readonly ProtocolAgentInvite[]>([]);

  readonly openLocalAgents = output();
  readonly done = output();
  readonly notice = output<string>();
  /** The link being followed, for the masthead's room map; null when there is none. */
  readonly seat = output<InviteAgentSeat | null>();

  protected readonly text = this.copy.text;
  protected readonly common = this.copy.common;

  protected readonly harness = signal<PromptHarness>(this.prefs.inviteHarness());
  protected readonly agentName = signal('');
  protected readonly creating = signal(false);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly link = signal<AgentInviteLink | null>(null);
  protected readonly copied = signal<'prompt' | 'link' | null>(null);
  private readonly seenListed = signal(false);

  private joinedAnnounced = false;

  protected readonly harnessOptions = computed(() => {
    const a = this.text().agent;
    return PROMPT_HARNESS_META.map(meta => ({
      id: meta.id,
      label: meta.id === 'other' ? a.otherHarnessLabel : meta.label,
    }));
  });

  protected readonly selectedHarnesses = computed<PromptHarness[]>(() => [this.harness()]);
  protected readonly linkOnly = computed(() => isLinkOnlyHarness(this.harness()));
  protected readonly defaultName = computed(() => defaultAgentName(this.harness()));

  protected readonly listedInvite = computed(() => {
    const current = this.link();
    if (!current) return undefined;
    return this.agentInvites().find(i => i.name === current.name);
  });

  protected readonly joinedMember = computed(() => {
    const current = this.link();
    const viewer = this.viewerMemberId();
    if (!current) return undefined;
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
    const trimmed = this.agentName().trim();
    if (this.linkOnly()) {
      return trimmed ? this.copy.format(a.doesJoinNamed, { name: trimmed }) : a.doesJoin;
    }
    return trimmed ? this.copy.format(a.doesReadGuideNamed, { name: trimmed }) : a.doesReadGuide;
  });

  protected readonly leftoverNotice = computed(() => {
    const a = this.text().agent;
    const now = this.clock.minute();
    const invites = this.agentInvites().filter(i => i.expiresAt > now);
    const latest = invites.at(-1);
    if (!latest) return null;
    const time = this.formatters.current().time.format(latest.expiresAt);
    const tpl = this.linkOnly() ? a.leftoverLink : a.leftoverPrompt;
    return this.copy.format(tpl, { name: latest.name, time });
  });

  protected readonly joinedHeading = computed(() =>
    this.copy.format(this.text().agent.joinedHeading, {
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
    this.copy.format(this.text().agent.joinedNote, {
      name: this.link()?.name ?? this.text().agent.agentFallback,
    })
  );

  protected readonly expiredErrorText = computed(() => {
    const a = this.text().agent;
    const tpl = this.linkOnly() ? a.expiredLinkError : a.expiredPromptError;
    return this.copy.format(tpl, { name: this.link()?.name ?? a.agentFallback });
  });

  protected readonly usedGuestText = computed(() =>
    this.copy.format(this.text().agent.usedGuestNote, {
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
            ? this.copy.format(a.step3Used, { name: current.name })
            : s3 === 'now'
              ? this.copy.format(a.step3Connecting, { name: current.name })
              : this.copy.format(a.step3Join, { name: current.name }),
        note: s3 === 'done' ? a.step3Done : s3 === 'now' && !this.host() ? a.step3NeedsHost : undefined,
      },
    ];
  });

  constructor() {
    let releaseClock: (() => void) | undefined;

    effect(() => {
      const current = this.link();
      const state = this.linkState();
      this.seat.emit(current && !this.isLocal() ? { name: current.name, joined: state === 'joined' } : null);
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
        this.notice.emit(this.copy.format(this.text().agent.joinedNotice, { name: current.name }));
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
    const chosenName = (this.agentName().trim() || defaultAgentName(chosenHarness) || this.text().agent.agentFallback).trim();
    const only = isLinkOnlyHarness(chosenHarness);

    this.creating.set(true);
    this.errorMessage.set(null);
    this.joinedAnnounced = false;
    this.seenListed.set(false);
    try {
      const answer = (await this.plane.command(this.roomId(), 'agent-invite', {
        name: chosenName,
      })) as unknown as { readonly token?: string };
      const token = answer.token;
      if (!token) throw new Error(this.text().agent.makeLinkError);

      const url = `${this.roomOrigin()}/agent/${encodeURIComponent(this.roomId())}#${encodeURIComponent(token)}`;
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
