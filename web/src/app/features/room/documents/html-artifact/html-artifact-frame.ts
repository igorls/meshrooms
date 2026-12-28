import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import {
  TRANSLATION_CONFIG,
  createRecursiveProxy,
  type TranslationNamespaces,
} from '@angular-translation-service/core';
import { ARTIFACT_FRAME_PATH } from '@domain/browser/artifact-frame';
import { hasMixedConfusableScripts, isReservedDisplayName } from '@domain/browser/protocol';
import type { RoomVfsApi, VfsRevisionAttribution } from '../../../../data-plane/protocol.model';
import { ThemeStore } from '../../../../platform/theme-store';
import { Avatar, type MemberView } from '../../../../ui/avatar/avatar';
import { Button } from '../../../../ui/button/button';
import { Icon } from '../../../../ui/icon/icon';
import { PaneCopy } from '../../side-pane/shared/shared';
import {
  DEFAULT_BRIDGE_HOST_READY_TIMEOUT_MS,
  HtmlArtifactBridge,
  canAutoContinueArtifact,
  createRoomVfsArtifactProvider,
  extractSignedArtifactAuthors,
  generateBridgeNonce,
  resolveArtifactScope,
  type ArtifactRuntimeError,
  type HtmlArtifactVfsProvider,
} from './html-artifact-bridge';
import {
  buildArtifactSrcdoc,
  readHostArtifactThemeVars,
  type ArtifactTheme,
} from './html-artifact-csp';
import { Tooltip } from '../../../../ui/tooltip/tooltip';

/** Localizable chrome strings for `HtmlArtifactFrame` (sourced from `pane.documents.artifact`). */
export type HtmlArtifactLabels = TranslationNamespaces['pane']['documents']['artifact'];

/** Verified roster metadata for one signed author shown on the Run gate. */
export interface ArtifactAuthorInfo {
  readonly memberId: string;
  readonly name: string;
  readonly avatar?: MemberView;
  readonly role?: 'host' | 'member' | 'agent';
  readonly operatorName?: string;
  readonly isSelf?: boolean;
  readonly departed?: boolean;
  readonly shortId?: string;
  readonly confusable?: boolean;
}

/** Approved artifact revision state preserved by the parent across View/Edit switches. */
export interface ArtifactApprovalState {
  readonly path: string;
  readonly rev: string | null;
  readonly html: string;
}

/** Short stable 4-char identifier tag derived from a member ID to disambiguate lookalike names. */
export function shortMemberTag(memberId: string): string {
  const clean = memberId.replace(/[^a-zA-Z0-9]/g, '');
  return (clean.slice(0, 4) || memberId.slice(0, 4)).toLowerCase();
}

/** Feature-local SVG paths (24x24 viewBox) so artifact controls add zero bytes to the eager main icon table. */
const ARTIFACT_GLYPHS = {
  refresh: ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'],
  expand: ['M15 3h6v6', 'M9 21H3v-6', 'M21 3l-7 7', 'M3 21l7-7'],
  collapse: ['M4 14h6v6', 'M20 10h-6V4', 'M14 10l7-7', 'M3 21l7-7'],
} as const;

const DIALOG_FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"]):not([data-artifact-sentinel-start]):not([data-artifact-sentinel-end])';

type StopReason = 'none' | 'updated-by-other' | 'navigated-away' | 'abuse-stopped' | 'host-unavailable';

/**
 * Sandboxed live HTML artifact preview (`docs/flows/html-artifacts.md`).
 *
 * Security & UX model:
 * - Never auto-runs: displays a Run gate showing structured signed op author chips
 *   (from VFS op-DAG `attributeRevision()`, with a distinct self badge, roster avatar/role,
 *   short member tag, and lookalike/confusable warning), informational last-updated time,
 *   exact folder read scope, and an honest disclosure.
 * - Tracks the approved revision (`approvedRevision`): on any revision or HTML
 *   change, fails closed and re-shows the Run gate unless signed op-DAG attribution
 *   proves every op strictly after `approvedRevision` was signed by `selfMemberId`.
 * - Renders inside a fresh `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">`
 *   loaded from `/artifact-frame` (which carries its own strict HTTP CSP so the iframe never
 *   inherits the main app's `script-src 'self'`), delivers the CSP-prefixed `srcdoc` once over
 *   a single-use loader `MessagePort`, and then establishes a private exact-case folder-scoped
 *   `MessagePort` bridge.
 * - Immediately stops and unmounts if the artifact navigates away or floods the bridge.
 * - In expanded fullscreen mode, makes everything outside the dialog `inert` and
 *   traps Tab/Shift+Tab around the iframe via focus sentinels plus trusted Escape
 *   forwarding over `MessagePort`.
 */
@Component({
  selector: 'mr-html-artifact-frame',
  imports: [Avatar, Button, Icon, Tooltip],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'onDocumentEscape($event)',
  },
  templateUrl: './html-artifact-frame.html',
  styleUrl: './html-artifact-frame.css',
})
export class HtmlArtifactFrame {
  private readonly doc = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly themeStore = inject(ThemeStore, { optional: true });
  private readonly paneCopy = inject(TRANSLATION_CONFIG, { optional: true }) ? inject(PaneCopy) : null;

  /** Raw HTML artifact source from the Room VFS document. */
  readonly html = input.required<string>();
  /** Canonical Room VFS path of the artifact (determines its exact-case folder read scope). */
  readonly documentPath = input<string>('');
  /** Current VFS revision of the HTML artifact (bound to the Run gate's approval check). */
  readonly revision = input<string | null>(null);
  /** Viewer's own member ID (compared strictly against signed op `memberId`s). */
  readonly selfMemberId = input<string | null>(null);
  /**
   * Signed VFS op-DAG attribution for this artifact (from `RoomVfsApi.attributeRevision()`).
   * When omitted and `vfs` + `roomId` are provided, `HtmlArtifactFrame` fetches attribution itself.
   */
  readonly attribution = input<VfsRevisionAttribution | null>(null);
  /** Optional informational last-updated timestamp (ms epoch) shown on the gate; never used for approval. */
  readonly updatedAt = input<number | null>(null);
  /** Roster-backed member ID to display-name resolver for signed op authors. */
  readonly authorNameOf = input<((memberId: string) => string) | null>(null);
  /** Optional rich roster-backed author metadata resolver (avatar, role, self flag, confusable check). */
  readonly authorInfoOf = input<((memberId: string) => ArtifactAuthorInfo) | null>(null);
  /** Optional approval state preserved by the host editor across View/Edit switches and draft saves. */
  readonly preservedApproval = input<ArtifactApprovalState | null>(null);
  /** Direct read-only VFS provider (takes precedence over `vfs` + `roomId`). */
  readonly vfsProvider = input<HtmlArtifactVfsProvider | null>(null);
  /** Optional Room VFS API + room ID convenience inputs wrapped in a read-only provider. */
  readonly vfs = input<RoomVfsApi | null>(null);
  readonly roomId = input<string | null>(null);
  /** Optional explicit theme override; defaults to `ThemeStore.resolved()`. */
  readonly themeOverride = input<ArtifactTheme | null>(null);
  /** Optional explicit copy override (defaults to `PaneCopy` `documents.artifact`). */
  readonly labels = input<HtmlArtifactLabels | null>(null);
  /** Timeout (ms) after `/artifact-frame` load before reporting the frame host unavailable. */
  readonly hostReadyTimeoutMs = input<number>(DEFAULT_BRIDGE_HOST_READY_TIMEOUT_MS);
  /** Fullscreen / expanded dialog toggle state. */
  readonly expanded = model<boolean>(false);
  /**
   * Whether the frame offers its own Expand. A host that can already open the whole document wide (the documents
   * sheet) turns it off, so the page never shows two expand buttons that do nearly the same thing.
   */
  readonly expandable = input(true);

  /** Emits whenever the artifact reports an uncaught error or unhandled promise rejection. */
  readonly runtimeError = output<ArtifactRuntimeError>();
  /** Emits whenever the user clicks Refresh. */
  readonly reloaded = output();
  /** Emits when the user's approval state changes (Run/auto-continue vs Stop/halt). */
  readonly approvalChange = output<ArtifactApprovalState | null>();
  /** Emits when Escape is pressed inside a focused running iframe while NOT in fullscreen mode. */
  readonly escapeRequested = output();

  protected readonly glyphs = ARTIFACT_GLYPHS;
  protected readonly running = signal(false);
  protected readonly verifyingRevision = signal(false);
  protected readonly stopReason = signal<StopReason>('none');
  protected readonly lastError = signal<ArtifactRuntimeError | null>(null);
  protected readonly errorDetailsOpen = signal(false);
  protected readonly frameGen = signal(0);
  private readonly approvedRevisionSig = signal<string | null>(null);
  private readonly fetchedAttribution = signal<VfsRevisionAttribution | null>(null);
  private readonly fetchedForKey = signal<string | null>(null);

  private readonly rootEl = viewChild<ElementRef<HTMLElement>>('root');
  private readonly frameEl = viewChild<ElementRef<HTMLIFrameElement>>('frame');
  private readonly expandBtnEl = viewChild<ElementRef<HTMLButtonElement>>('expandBtn');

  private bridge: HtmlArtifactBridge | null = null;
  private mountedIframe: HTMLIFrameElement | null = null;
  private historyBaselineHref: string | null = null;
  private historyBaselineLength = 0;
  private popstateCleanup: (() => void) | null = null;
  private lastSrcdoc = '';
  private approvedPath: string | null = null;
  private approvedRevision: string | null = null;
  private approvedHtml: string | null = null;
  private hydratedPreserved = false;
  private lastPath: string | null = null;
  private attributionFetchGen = 0;
  private previouslyFocused: HTMLElement | null = null;
  private inertSiblings: HTMLElement[] = [];
  private wasExpanded = false;

  protected readonly copy = computed<HtmlArtifactLabels>(() => {
    const explicit = this.labels();
    if (explicit) return explicit;
    if (this.paneCopy) return this.paneCopy.text().documents.artifact;
    return createRecursiveProxy() as HtmlArtifactLabels;
  });

  protected readonly resolvedTheme = computed<ArtifactTheme>(
    () => this.themeOverride() ?? this.themeStore?.resolved() ?? 'light',
  );

  protected readonly scope = computed(() => resolveArtifactScope(this.documentPath()));

  protected readonly effectiveProvider = computed<HtmlArtifactVfsProvider | null>(() => {
    const direct = this.vfsProvider();
    if (direct) return direct;
    const api = this.vfs();
    const rid = this.roomId();
    return api && rid ? createRoomVfsArtifactProvider(api, rid) : null;
  });

  protected readonly effectiveAttribution = computed<VfsRevisionAttribution | null>(
    () => this.attribution() ?? this.fetchedAttribution(),
  );

  protected readonly signedAuthorIds = computed(() => extractSignedArtifactAuthors(this.effectiveAttribution()));

  protected readonly signedAuthors = computed<readonly ArtifactAuthorInfo[]>(() => {
    const ids = this.signedAuthorIds();
    const infoResolver = this.authorInfoOf();
    const nameResolver = this.authorNameOf();
    const selfId = this.selfMemberId();
    const fallbackSomeone = this.paneCopy?.text().documents.someone ?? null;
    const formerMemberLabel = this.paneCopy?.text().thisWork.formerMember ?? null;
    return ids.slice(0, 4).map(id => {
      if (infoResolver) return infoResolver(id);
      const isSelf = selfId !== null && id === selfId;
      const resolvedName = nameResolver ? nameResolver(id) : id;
      const departed = !isSelf && fallbackSomeone !== null && resolvedName === fallbackSomeone;
      const name = departed && formerMemberLabel ? formerMemberLabel : resolvedName;
      return {
        memberId: id,
        name,
        isSelf,
        ...(departed ? { departed: true } : {}),
        shortId: shortMemberTag(id),
        confusable: !isSelf && !departed && (hasMixedConfusableScripts(name) || isReservedDisplayName(name)),
      };
    });
  });

  protected readonly extraAuthorCount = computed(() => Math.max(0, this.signedAuthorIds().length - 4));

  protected readonly updatedAtSummary = computed<string | null>(() => {
    const ts = this.updatedAt() ?? this.effectiveAttribution()?.latestAt ?? null;
    if (ts === null || !Number.isFinite(ts) || ts <= 0) return null;
    const when = this.paneCopy
      ? `${this.paneCopy.formatStamp(ts)} ${this.paneCopy.formatTime(ts)}`
      : `${new Date(ts).toISOString().replace('T', ' ').slice(0, 16)} UTC`;
    return this.formatCopy(this.copy().gateUpdatedAt, { when });
  });

  protected readonly attributionFlags = computed<readonly string[]>(() => {
    const attr = this.effectiveAttribution();
    if (!attr) return [];
    const t = this.copy();
    const flags: string[] = [];
    if (!attr.complete && this.signedAuthorIds().length > 0) {
      flags.push(t.gateIncompleteHistory);
    }
    if (!attr.hasCommitForRev) {
      flags.push(t.gateUncommitted);
    }
    return flags;
  });

  protected readonly sandboxBadgeText = computed(() => {
    const t = this.copy();
    if (!this.effectiveProvider()) return t.sandboxBadgeNoVfs;
    const scope = this.scope();
    if (scope.kind === 'folder') {
      return this.formatCopy(t.sandboxBadgeFolder, { folder: scope.displayPrefix });
    }
    return t.sandboxBadgeSelfOnly;
  });

  protected readonly scopeSummaryText = computed(() => {
    const t = this.copy();
    if (!this.effectiveProvider()) return t.gateScopeNoVfs;
    const scope = this.scope();
    if (scope.kind === 'folder') {
      return this.formatCopy(t.gateScopeFolder, { folder: scope.displayPrefix });
    }
    return t.gateScopeSelfOnly;
  });

  protected readonly frameTitle = computed(() => {
    const path = this.documentPath().trim();
    const base = this.copy().frameTitle;
    return path ? `${base}: ${path}` : base;
  });

  protected readonly errorLocation = computed(() => {
    const err = this.lastError();
    if (!err || err.line === undefined) return '';
    return err.column !== undefined ? `L${String(err.line)}:${String(err.column)}` : `L${String(err.line)}`;
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.teardownBridge();
      this.mountedIframe = null;
      this.restoreInertSiblings();
    });

    // When caller passes `vfs` + `roomId` without explicit `attribution`, load op-DAG attribution automatically.
    effect(() => {
      const explicit = this.attribution();
      const api = this.vfs();
      const rid = this.roomId();
      const path = this.documentPath();
      const rev = this.revision();
      const sinceRev = this.approvedRevisionSig();

      if (explicit !== null || !api?.attributeRevision || !rid || !path) {
        untracked(() => {
          this.fetchedAttribution.set(null);
          this.fetchedForKey.set(null);
        });
        return;
      }

      const key = this.attributionFetchKey(path, rev, sinceRev);
      const gen = ++this.attributionFetchGen;
      const opts = sinceRev !== null ? { sinceRev } : undefined;
      void api.attributeRevision(rid, path, opts).then(
        result => {
          if (gen === this.attributionFetchGen) {
            this.fetchedAttribution.set(result);
            this.fetchedForKey.set(key);
          }
        },
        () => {
          if (gen === this.attributionFetchGen) {
            this.fetchedAttribution.set(null);
            this.fetchedForKey.set(key);
          }
        },
      );
    });

    // Fail-closed Run-gate lifecycle:
    // - Switching `documentPath` always stops & resets the gate.
    // - On initial mount for a path with `preservedApproval` (e.g. returning from Edit -> Save -> View),
    //   resumes immediately if exact rev+html match, or enters `verifyingRevision` and requires signed
    //   op-DAG attribution to prove every op since `preserved.rev` was signed by `selfMemberId`.
    // - While running, any change to `html` or `revision` MUST pass `canAutoContinueArtifact`
    //   using signed op-DAG attribution (or exact-byte draft-to-save promotion when the viewer saves
    //   the exact unsaved draft they already approved).
    effect(() => {
      const path = this.documentPath();
      const html = this.html();
      const rev = this.revision();
      const selfId = this.selfMemberId();
      const explicitAttr = this.attribution();
      const attr = this.effectiveAttribution();
      const doneKey = this.fetchedForKey();
      const api = this.vfs();
      const rid = this.roomId();
      const preserved = this.preservedApproval();

      untracked(() => {
        if (this.lastPath !== null && this.lastPath !== path) {
          this.teardownBridge();
          this.mountedIframe = null;
          this.running.set(false);
          this.verifyingRevision.set(false);
          this.stopReason.set('none');
          this.lastError.set(null);
          this.errorDetailsOpen.set(false);
          this.approvedPath = null;
          this.approvedRevision = null;
          this.approvedRevisionSig.set(null);
          this.approvedHtml = null;
          this.hydratedPreserved = false;
          this.lastPath = path;
          return;
        }
        this.lastPath = path;

        // Hydrate preserved approval once per mount/path (never auto-runs unapproved edits).
        if (!this.running() && !this.hydratedPreserved) {
          this.hydratedPreserved = true;
          if (preserved !== null && preserved.path === path && path.length > 0) {
            if (preserved.rev === rev && preserved.html === html) {
              this.approvedPath = path;
              this.approvedRevision = rev;
              this.approvedRevisionSig.set(rev);
              this.approvedHtml = html;
              this.running.set(true);
              return;
            }
            if (preserved.rev !== null && rev !== null && preserved.rev !== rev && selfId !== null) {
              this.approvedPath = path;
              this.approvedRevision = preserved.rev;
              this.approvedRevisionSig.set(preserved.rev);
              this.approvedHtml = preserved.html;
              this.running.set(true);
              // Fall through to verify signed op-DAG attribution before mounting any iframe.
            }
          }
        }

        if (!this.running()) return;

        if (this.approvedPath !== path) {
          this.haltForReapproval();
          return;
        }

        // Exact-byte draft-to-save promotion: viewer approved an unsaved draft (`approvedRevision === null`),
        // then saved those exact bytes (`preserved` updated by DocumentEditor.save() with zero remote merges).
        if (
          this.approvedRevision === null &&
          this.approvedHtml === html &&
          rev !== null &&
          preserved !== null &&
          preserved.path === path &&
          preserved.rev === rev &&
          preserved.html === html
        ) {
          this.approvedRevision = rev;
          this.approvedRevisionSig.set(rev);
          if (this.verifyingRevision()) {
            this.verifyingRevision.set(false);
          }
          return;
        }

        const canContinue = canAutoContinueArtifact({
          approvedRevision: this.approvedRevision,
          currentRevision: rev,
          approvedHtml: this.approvedHtml,
          currentHtml: html,
          selfMemberId: selfId,
          attribution: attr,
        });

        if (canContinue) {
          const changed = this.approvedRevision !== rev || this.approvedHtml !== html;
          this.approvedRevision = rev;
          this.approvedRevisionSig.set(rev);
          this.approvedHtml = html;
          if (this.verifyingRevision()) {
            this.verifyingRevision.set(false);
          }
          if (changed) {
            this.approvalChange.emit({ path, rev, html });
          }
          return;
        }

        const canAwaitAsync =
          explicitAttr === null &&
          typeof api?.attributeRevision === 'function' &&
          rid !== null &&
          rid.length > 0 &&
          path.length > 0 &&
          rev !== null &&
          this.approvedRevision !== null &&
          rev !== this.approvedRevision &&
          selfId !== null;

        if (canAwaitAsync) {
          const expectedKey = this.attributionFetchKey(path, rev, this.approvedRevision);
          if (doneKey !== expectedKey) {
            this.teardownBridge();
            this.mountedIframe = null;
            this.verifyingRevision.set(true);
            return;
          }
        }

        this.haltForReapproval();
      });
    });

    // Mount a fresh `/artifact-frame` iframe + MessagePort bridge ONLY while `running()` is true and verified.
    effect(() => {
      const isRunning = this.running() && !this.verifyingRevision();
      const iframe = this.frameEl()?.nativeElement;
      const html = this.html();
      const documentPath = this.documentPath();
      const provider = this.effectiveProvider();
      this.frameGen();

      if (!isRunning || !iframe) {
        untracked(() => {
          this.teardownBridge();
          this.mountedIframe = null;
        });
        return;
      }

      // Never reuse an existing iframe element when re-rendering (eliminates swap/reload races).
      if (this.mountedIframe === iframe) {
        untracked(() => {
          this.teardownBridge();
          this.mountedIframe = null;
          this.frameGen.update(n => n + 1);
        });
        return;
      }

      const theme = untracked(() => this.resolvedTheme());
      untracked(() => {
        this.mountArtifact(iframe, html, documentPath, provider, theme);
      });
    });

    // Push theme changes live over the connected MessagePort without reloading the iframe.
    effect(() => {
      const theme = this.resolvedTheme();
      this.themeStore?.appearance();
      const activeBridge = this.bridge;
      if (!activeBridge) return;
      const vars = readHostArtifactThemeVars(this.doc, theme);
      activeBridge.notifyThemeChange(theme, vars);
    });

    // Expand switched off while expanded (the host went wide, say): the frame goes back into the page.
    effect(() => {
      if (!this.expandable() && this.expanded()) this.expanded.set(false);
    });

    // Modal dialog `inert` isolation, focus move, and focus return when toggling expanded mode.
    effect(() => {
      const isExpanded = this.expanded();
      untracked(() => {
        if (isExpanded === this.wasExpanded) return;
        this.wasExpanded = isExpanded;
        if (isExpanded) {
          const active = this.doc.activeElement;
          this.previouslyFocused = active instanceof HTMLElement ? active : null;
          this.applyInertOutsideDialog();
          afterNextRender(
            () => {
              const target = this.expandBtnEl()?.nativeElement ?? this.rootEl()?.nativeElement;
              target?.focus({ preventScroll: true });
            },
            { injector: this.injector },
          );
        } else {
          this.restoreInertSiblings();
          const returnTo = this.previouslyFocused;
          this.previouslyFocused = null;
          afterNextRender(
            () => {
              const fallback = this.expandBtnEl()?.nativeElement;
              const target = returnTo && this.doc.contains(returnTo) ? returnTo : fallback;
              target?.focus({ preventScroll: true });
            },
            { injector: this.injector },
          );
        }
      });
    });
  }

  /** Explicit user approval to mount and execute the current revision of the sandboxed artifact. */
  protected run(): void {
    const path = this.documentPath();
    const rev = this.revision();
    const html = this.html();
    this.hydratedPreserved = true;
    this.approvedPath = path;
    this.approvedRevision = rev;
    this.approvedRevisionSig.set(rev);
    this.approvedHtml = html;
    this.verifyingRevision.set(false);
    this.stopReason.set('none');
    this.lastError.set(null);
    this.errorDetailsOpen.set(false);
    this.running.set(true);
    this.approvalChange.emit({ path, rev, html });
  }

  /** Stops the running artifact and returns to the Run gate. */
  protected stop(): void {
    this.teardownBridge();
    this.mountedIframe = null;
    this.hydratedPreserved = true;
    this.running.set(false);
    this.verifyingRevision.set(false);
    this.stopReason.set('none');
    this.approvedPath = null;
    this.approvedRevision = null;
    this.approvedRevisionSig.set(null);
    this.approvedHtml = null;
    this.lastError.set(null);
    this.errorDetailsOpen.set(false);
    this.approvalChange.emit(null);
  }

  /** Reloads the running sandboxed iframe into a brand-new iframe with a fresh handshake nonce. */
  protected refresh(): void {
    if (!this.running()) return;
    this.frameGen.update(n => n + 1);
    this.reloaded.emit();
  }

  protected toggleExpanded(): void {
    this.expanded.update(v => !v);
  }

  protected exitExpanded(): void {
    if (this.expanded()) {
      this.expanded.set(false);
    }
  }

  protected toggleErrorDetails(): void {
    this.errorDetailsOpen.update(v => !v);
  }

  protected dismissError(): void {
    this.lastError.set(null);
    this.errorDetailsOpen.set(false);
  }

  /**
   * Notifies the bridge of each iframe `load` event. Never posts to `iframe.contentWindow`.
   */
  protected onFrameLoad(): void {
    this.bridge?.notifyFrameLoad();
  }

  /**
   * Notifies the bridge when the iframe fails to load `/artifact-frame`.
   */
  protected onFrameError(): void {
    this.bridge?.notifyFrameError();
  }

  protected onDocumentEscape(event: Event): void {
    if (!this.expanded()) return;
    event.stopPropagation();
    this.expanded.set(false);
  }

  /** Moves focus to the first focusable control inside the expanded dialog (called by end sentinel on Tab out of iframe). */
  protected focusFirstInDialog(): void {
    if (!this.expanded()) return;
    const focusables = this.dialogFocusables();
    focusables[0]?.focus();
  }

  /** Moves focus to the last focusable element inside the expanded dialog (called by start sentinel on Shift+Tab). */
  protected focusLastInDialog(): void {
    if (!this.expanded()) return;
    const focusables = this.dialogFocusables();
    focusables[focusables.length - 1]?.focus();
  }

  /** Returns the current one-time handshake nonce (intended for diagnostics/testing; never rendered in DOM). */
  activeBridgeNonce(): string | null {
    return this.bridge?.initNonce ?? null;
  }

  /** Returns the latest assembled `srcdoc` payload delivered to `/artifact-frame`. */
  currentSrcdoc(): string {
    return this.lastSrcdoc;
  }

  protected formatCopy(template: string, params: Record<string, string | number>): string {
    if (this.paneCopy) return this.paneCopy.format(template, params);
    return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k: string) => String(params[k] ?? ''));
  }

  private dialogFocusables(): HTMLElement[] {
    const container = this.rootEl()?.nativeElement;
    if (!container) return [];
    return [...container.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR)].filter(
      node => node.offsetParent !== null || node.tagName === 'IFRAME',
    );
  }

  private applyInertOutsideDialog(): void {
    this.restoreInertSiblings();
    const marked: HTMLElement[] = [];
    let current: HTMLElement = this.host.nativeElement;
    while (current !== this.doc.body) {
      const parent = current.parentElement;
      if (!parent) break;
      for (const child of Array.from(parent.children)) {
        if (child === current || !(child instanceof HTMLElement)) continue;
        if (!child.inert) {
          child.inert = true;
          marked.push(child);
        }
      }
      current = parent;
    }
    this.inertSiblings = marked;
  }

  private restoreInertSiblings(): void {
    for (const el of this.inertSiblings) {
      el.inert = false;
    }
    this.inertSiblings = [];
  }

  private attributionFetchKey(path: string, rev: string | null, sinceRev: string | null): string {
    return `${path}\0${rev ?? ''}\0${sinceRev ?? ''}`;
  }

  private haltWithReason(reason: StopReason, clearErrors = false, rewindHistory = false): void {
    const iframeToDetach = rewindHistory ? this.mountedIframe : null;
    const hostWindow = this.doc.defaultView;
    const baseHref = this.historyBaselineHref;
    const baseLen = this.historyBaselineLength;
    this.teardownBridge();
    this.mountedIframe = null;
    if (rewindHistory && iframeToDetach && iframeToDetach.isConnected) {
      iframeToDetach.remove();
    }
    if (rewindHistory && hostWindow && baseHref !== null) {
      const delta = hostWindow.history.length - baseLen;
      if (delta > 0 && hostWindow.location.href === baseHref) {
        try {
          hostWindow.history.go(-delta);
        } catch {
          // Ignore history rewind errors in synthetic environments.
        }
      }
    }
    this.running.set(false);
    this.verifyingRevision.set(false);
    this.stopReason.set(reason);
    this.approvedPath = null;
    this.approvedRevision = null;
    this.approvedRevisionSig.set(null);
    this.approvedHtml = null;
    if (clearErrors) {
      this.lastError.set(null);
      this.errorDetailsOpen.set(false);
    }
    this.approvalChange.emit(null);
  }

  private haltForReapproval(): void {
    this.haltWithReason('updated-by-other', true);
  }

  private mountArtifact(
    iframe: HTMLIFrameElement,
    html: string,
    documentPath: string,
    provider: HtmlArtifactVfsProvider | null,
    theme: ArtifactTheme,
  ): void {
    this.teardownBridge();
    this.lastError.set(null);
    this.errorDetailsOpen.set(false);

    const hostWindow = this.doc.defaultView;
    if (!hostWindow) return;

    const initNonce = generateBridgeNonce();
    const scope = resolveArtifactScope(documentPath);
    const themeVars = readHostArtifactThemeVars(this.doc, theme);
    const srcdoc = buildArtifactSrcdoc({
      html,
      initNonce,
      documentPath,
      scopePrefix: scope.displayPrefix,
      theme,
      themeVars,
    });
    this.lastSrcdoc = srcdoc;

    const bridge = new HtmlArtifactBridge({
      hostWindow,
      documentPath,
      provider,
      initNonce,
      srcdoc,
      hostReadyTimeoutMs: this.hostReadyTimeoutMs(),
      onRuntimeError: err => {
        this.lastError.set(err);
        this.runtimeError.emit(err);
      },
      onEscapeKey: () => {
        if (this.expanded()) {
          this.exitExpanded();
        } else {
          this.escapeRequested.emit();
        }
      },
      onNavigatedAway: () => {
        this.bridge = null;
        this.haltWithReason('navigated-away', false, true);
      },
      onAbuseStopped: () => {
        this.bridge = null;
        this.haltWithReason('abuse-stopped');
      },
      onHostUnavailable: () => {
        this.bridge = null;
        this.haltWithReason('host-unavailable');
      },
    });
    this.bridge = bridge;
    this.mountedIframe = iframe;
    this.historyBaselineHref = hostWindow.location.href;
    this.historyBaselineLength = hostWindow.history.length;
    const onPopState = (): void => {
      this.haltWithReason('navigated-away');
    };
    hostWindow.addEventListener('popstate', onPopState);
    this.popstateCleanup = () => {
      hostWindow.removeEventListener('popstate', onPopState);
    };
    // Load the dedicated `/artifact-frame` host shell (independent strict HTTP CSP, opaque `null` origin),
    // then attach its contentWindow for host-ready / init source verification (bridge never posts to contentWindow).
    iframe.src = ARTIFACT_FRAME_PATH;
    bridge.attach(iframe.contentWindow);
  }

  private teardownBridge(): void {
    if (this.popstateCleanup) {
      this.popstateCleanup();
      this.popstateCleanup = null;
    }
    this.historyBaselineHref = null;
    this.historyBaselineLength = 0;
    if (this.bridge) {
      this.bridge.destroy();
      this.bridge = null;
    }
  }
}
