import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { ReactionEmoji } from '@domain/browser/reactions';

type LandingFx = typeof import('./reaction-landing-fx');
let landingFx: LandingFx | undefined;
let landingFxLoad: Promise<LandingFx> | undefined;
/** The landing motion, and the watch for when a reader can see it, load apart from the transcript. */
const loadLandingFx = () =>
  (landingFxLoad ??= import('./reaction-landing-fx').then(fx => {
    landingFx = fx;
    return fx;
  }));

/** One member's reaction that this reader has not yet seen land on the chip. */
export interface ReactionOwed {
  /** Tells this landing from the member's earlier ones on the same chip. */
  readonly token: string;
  readonly memberId: string;
  readonly name: string;
  readonly agent: boolean;
  /** The reader's own reaction: it plays at once and carries no name. */
  readonly self: boolean;
}

/**
 * The emoji and count inside a reaction chip. The host keeps its own chip styling. Reactions the reader has not
 * seen land are held back (a new chip stays out of sight, a joined one shows its earlier count) until the chip is
 * in the reader's view; then the landing plays, once.
 */
@Component({
  selector: 'button[mrReactionChip]',
  templateUrl: './reaction-chip.html',
  styleUrl: './reaction-chip.css',
  host: {
    class: 'mr-reaction-chip',
    '[class.is-unseen]': 'fresh()',
  },
})
export class ReactionChip {
  readonly emoji = input.required<ReactionEmoji>();
  readonly count = input.required<number>();
  /** The reactions on this chip whose landing the reader has yet to see. */
  readonly owed = input<readonly ReactionOwed[]>([]);
  /** The reactions whose landing the reader has now seen. */
  readonly landed = output<readonly ReactionOwed[]>();

  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly emojiEl = viewChild.required<ElementRef<HTMLElement>>('emojiEl');
  private readonly countEl = viewChild.required<ElementRef<HTMLElement>>('countEl');

  private readonly settled = signal<ReadonlySet<string>>(new Set());
  private readonly pending = computed(() => {
    const settled = this.settled();
    return this.owed().filter(o => !settled.has(o.token));
  });
  /** Every reaction on the chip is still to land, so the chip itself has not been seen. */
  protected readonly fresh = computed(() => this.pending().length > 0 && this.pending().length >= this.count());
  /** The count as the reader last saw it. */
  protected readonly shownCount = computed(() => (this.fresh() ? this.count() : this.count() - this.pending().length));
  private readonly waiting = computed(() => this.pending().length > 0);
  private readonly eager = computed(() => this.pending().some(o => o.self));

  constructor() {
    afterNextRender(() => {
      const view = this.host.ownerDocument.defaultView;
      if (view && 'requestIdleCallback' in view) view.requestIdleCallback(() => void loadLandingFx());
      else void loadLandingFx();
    });

    effect(onCleanup => {
      if (!this.waiting()) return;
      const eager = this.eager();
      let stop: (() => void) | undefined;
      let over = false;
      void loadLandingFx().then(
        fx => {
          if (over) return;
          stop = this.injector.get(fx.Sight).watch(
            this.host,
            animate => {
              this.land(animate);
            },
            eager
          );
        },
        () => {
          // Without the motion there is nothing to wait for: show what was held back.
          if (!over) this.land(false);
        }
      );
      onCleanup(() => {
        over = true;
        stop?.();
      });
    });
  }

  private land(animate: boolean): void {
    const pending = untracked(this.pending);
    if (pending.length === 0) return;
    const count = untracked(this.count);
    const fresh = untracked(this.fresh);
    const others = pending.filter(o => !o.self);
    const scene = {
      host: this.host,
      emojiEl: this.emojiEl().nativeElement,
      countEl: this.countEl().nativeElement,
      emoji: untracked(this.emoji),
      arrived: fresh,
      previousCount: fresh ? null : count - pending.length,
      by: others.length > 1 ? `${others[0].name} +${String(others.length - 1)}` : (others.at(0)?.name ?? ''),
      byAgent: others.at(0)?.agent ?? false,
    };

    // The motion starts from what the reader was shown; settling then puts the real count underneath it.
    if (animate && landingFx) landingFx.playReactionLanding(scene);
    this.settled.update(settled => new Set([...settled, ...pending.map(o => o.token)]));
    this.landed.emit(pending);
  }
}
