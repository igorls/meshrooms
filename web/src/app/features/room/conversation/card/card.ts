import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ARTIFACT_FRAME_PATH } from '@domain/browser/artifact-frame';
import type { AttachmentRef } from '@domain/browser/files';
import { ThemeStore } from '../../../../platform/theme-store';
import type { CardStop } from '../../../../state/prefs/card-trust';
import { scheduleTimeout } from '../../../../platform/timers';
import { Button } from '../../../../ui/button/button';
import { CheckboxRow } from '../../../../ui/checkbox-row/checkbox-row';
import { buildCardDocument, makeCardNonce, readHostCardUiVars } from './card-document';
import { CardFrameHost } from './card-frame-host';
import { trackLiveCard } from './card-live';
import { clampCardHeight, type CardFrameMode } from './card-model';
import { readCardHtml, type CardFetch, type CardHtml } from './card-source';

/** The words a card shows, already in the reader's language and with the sender's name filled in. */
export interface CardLabels {
  readonly heading: string;
  readonly note: string;
  readonly show: string;
  readonly hide: string;
  readonly always: string;
  readonly loading: string;
  readonly tooLarge: string;
  readonly notText: string;
  /** Said when the markup has more elements, or nests them deeper, than a card may. */
  readonly tooHeavy: string;
  readonly unavailable: string;
  /** Said in place of the card when it was stopped because the page moved while it ran. */
  readonly moved: string;
  readonly frameTitle: string;
}

/**
 * A card in the stream (#407): HTML an agent sent, run in a sandboxed frame once the reader asks for it.
 *
 * Until the reader chooses Show (or has chosen to always show this sender's cards), there is no frame in the page:
 * only the title, where it comes from and the Show button. The same component shows a plain `.html` attachment as a
 * Preview, without the theme layer and without the always choice.
 *
 * The frame is only safe inside a page whose `frame-src` names the shell's exact address and nothing else (every app
 * page does, pinned in their tests): that policy, not the frame's own or the sandbox, is what stops the framed document
 * from navigating itself to another site.
 */
@Component({
  selector: 'mr-agent-card',
  imports: [Button, CheckboxRow],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './card.html',
  styleUrl: './card.css',
  host: {
    class: 'mr-agent-card',
    '[class.mr-agent-card--open]': 'frameHtml() !== null',
    '[attr.data-frame]': 'frame()',
  },
})
export class Card {
  private readonly doc = inject(DOCUMENT);
  private readonly themeStore = inject(ThemeStore, { optional: true });

  /** The attachment that holds the HTML. */
  readonly attachment = input.required<AttachmentRef>();
  /** The blob: URL of the received file, or null while this device does not have it. */
  readonly url = input<string | null>(null);
  readonly frame = input<CardFrameMode>('card');
  /** The height the card asked for. With one, the frame keeps it; without, the frame follows the content. */
  readonly height = input<number | undefined>(undefined);
  /** Whether the theme layer goes in: yes for a card, no for a plain Preview. */
  readonly themed = input<boolean>(true);
  /** Whether the reader chose to always show this sender's cards. */
  readonly always = input<boolean>(false);
  /** Set when this file's card was already taken down in this room: it is not shown and Show is not offered. */
  readonly stopped = input<CardStop | null>(null);
  /** Whether the always choice is offered at all. A plain Preview does not offer it. */
  readonly offerAlways = input<boolean>(true);
  readonly labels = input.required<CardLabels>();
  /** Stands in for `fetch` in tests. */
  readonly fetcher = input<CardFetch | undefined>(undefined);

  /** Asks the room for the file when the reader wants the card and this device does not have it yet. */
  readonly fetchFile = output<AttachmentRef>();
  readonly chooseAlways = output<boolean>();
  /** Tells the room this file's card was taken down, so it stays down when the row is drawn again. */
  readonly stop = output<CardStop>();
  /** Records the interruption marker before an automatic display. A failed write leaves the reader a manual Show. */
  readonly beforeUnasked = input<() => boolean>(() => false);

  private readonly frameEl = viewChild<ElementRef<HTMLIFrameElement>>('frame');
  /** The hash of the file the reader asked to see: Show is a yes to this content, not to whatever the message later holds. */
  private readonly asked = signal('');
  private readonly dismissed = signal('');
  /** The hash of a file whose card was taken down. It stays down: Show is not offered for it again. */
  private readonly takenDown = signal<{ readonly sha256: string; readonly why: CardStop } | null>(null);
  private readonly loaded = signal<{ readonly sha256: string; readonly url: string; readonly result: CardHtml } | null>(null);
  private readonly failed = signal(false);
  private readonly reported = signal<number | null>(null);
  private host: CardFrameHost | null = null;
  private requested = '';

  /** Whether the reader wants the card on screen. */
  protected readonly wanted = computed(() => {
    const sha = this.attachment().sha256;
    return !this.down() && this.dismissed() !== sha && (this.asked() === sha || this.always());
  });
  /** Whether this card was taken down: it navigated, flooded its port, or the page was moved while it ran. */
  protected readonly down = computed<CardStop | null>(() => {
    const mine = this.takenDown();
    return this.stopped() ?? (mine && mine.sha256 === this.attachment().sha256 ? mine.why : null);
  });
  private readonly current = computed(() => {
    const loaded = this.loaded();
    if (!loaded || loaded.sha256 !== this.attachment().sha256) return null;
    const result = loaded.result;
    if ('problem' in result && result.problem === 'unavailable' && loaded.url !== this.url()) return null;
    return result;
  });
  /** The HTML to run, or null: this alone decides whether a frame exists. */
  protected readonly frameHtml = computed(() => {
    if (!this.wanted() || this.failed()) return null;
    const result = this.current();
    return result && 'html' in result ? result.html : null;
  });
  protected readonly problem = computed(() => {
    if (!this.wanted() && !this.down()) return '';
    const labels = this.labels();
    if (this.down() === 'moved') return labels.moved;
    if (this.down() || this.failed()) return labels.unavailable;
    const result = this.current();
    if (!result || 'html' in result) return '';
    if (result.problem === 'too-large') return labels.tooLarge;
    if (result.problem === 'not-text') return labels.notText;
    return result.problem === 'too-heavy' ? labels.tooHeavy : labels.unavailable;
  });
  protected readonly loading = computed(() => this.wanted() && !this.failed() && this.current() === null);
  protected readonly frameHeight = computed(() => clampCardHeight(this.height() ?? this.reported() ?? undefined));

  constructor() {
    // Read the file once the reader wants the card: from this device if it is here, else ask the room for it.
    effect(onCleanup => {
      if (!this.wanted() || this.current() !== null) return;
      const ref = this.attachment();
      const url = this.url();
      if (!url) {
        if (this.requested !== ref.sha256) {
          this.requested = ref.sha256;
          untracked(() => {
            this.fetchFile.emit(ref);
          });
        }
        return;
      }
      let active = true;
      onCleanup(() => { active = false; });
      const fetcher = this.fetcher() ?? (target => fetch(target));
      void readCardHtml(ref, url, fetcher).then(result => {
        if (active) this.loaded.set({ sha256: ref.sha256, url, result });
      });
    });

    // A frame exists only while there is HTML to run in it; each one is new, with its own nonce.
    effect(onCleanup => {
      const iframe = this.frameEl()?.nativeElement;
      const html = this.frameHtml();
      const win = this.doc.defaultView;
      if (!iframe || html === null || !win) return;
      const sha = this.attachment().sha256;
      if (untracked(() => this.asked() !== sha && !this.beforeUnasked()())) {
        this.dismissed.set(sha);
        return;
      }
      const theme = untracked(() => this.themeStore?.resolved() ?? 'light');
      const nonce = makeCardNonce();
      let misbehaved = false;
      const host = new CardFrameHost({
        window: win,
        nonce,
        srcdoc: buildCardDocument({
          html,
          nonce,
          frame: untracked(() => this.frame()),
          themed: untracked(() => this.themed()),
          theme,
          vars: readHostCardUiVars(this.doc, theme),
        }),
        onHeight: px => {
          this.reported.set(px);
        },
        onReady: () => undefined,
        onFailed: delivered => {
          // The shell never answering is the app's trouble and can be tried again. A card that had its document and
          // then failed did something a card does not do, so it stays down and loses the always choice.
          if (delivered) {
            misbehaved = true;
            this.takeDown('misbehaved');
          } else {
            this.failed.set(true);
          }
        },
      });
      this.host = host;
      // A card can move or add to the page's history without a click in some browsers. If the page is moved while
      // cards run, one of them is taken down (card-live.ts); if this card misbehaved, any entries it added are rewound.
      const stopLive = trackLiveCard(win, {
        frame: iframe,
        moved: () => {
          this.takeDown('moved');
        },
      });
      iframe.src = ARTIFACT_FRAME_PATH;
      host.attach(iframe.contentWindow);
      onCleanup(() => {
        host.destroy();
        if (this.host === host) this.host = null;
        this.reported.set(null);
        stopLive(misbehaved);
      });
    });

    // The frame's height is set on the element, not in the template: the page policy allows no style attributes.
    effect(() => {
      const iframe = this.frameEl()?.nativeElement;
      if (iframe) iframe.style.height = `${String(this.frameHeight())}px`;
    });

    // A theme switch restyles a running card without loading it again.
    effect(onCleanup => {
      const theme = this.themeStore?.resolved() ?? 'light';
      this.themeStore?.appearance();
      if (!this.themed() || this.frameHtml() === null) return;
      // After the app's own theme has landed on the document, so the values read are the new ones.
      onCleanup(
        scheduleTimeout(() => {
          this.host?.setTheme(theme, readHostCardUiVars(this.doc, theme));
        }, 0)
      );
    });
  }

  protected onFrameLoad(): void {
    this.host?.notifyLoad();
  }

  protected onFrameError(): void {
    this.host?.notifyError();
  }

  protected show(): void {
    if (this.down()) return;
    const result = this.current();
    if (result && 'problem' in result && result.problem === 'unavailable') this.loaded.set(null);
    this.requested = '';
    this.failed.set(false);
    this.dismissed.set('');
    this.asked.set(this.attachment().sha256);
  }

  protected hide(): void {
    this.host?.destroy();
    this.host = null;
    this.asked.set('');
    this.dismissed.set(this.attachment().sha256);
  }

  private takeDown(why: CardStop): void {
    if (this.down()) return;
    this.takenDown.set({ sha256: this.attachment().sha256, why });
    this.stop.emit(why);
    this.asked.set('');
    if (this.always()) this.chooseAlways.emit(false);
  }

  protected onAlways(on: boolean): void {
    this.chooseAlways.emit(on);
  }
}
