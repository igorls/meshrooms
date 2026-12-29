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
import { TranslationService } from '@angular-translation-service/core';
import { LoadFailure } from '../../../boot/load-failure';
import type {
  CanvasCardRef,
  CanvasColorPreset,
  CanvasShapeKind,
  CanvasTextSize,
} from '../../../data-plane/canvas-contract';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import type { WorldRect } from '../../../data-plane/protocol.model';
import { COARSE_POINTER } from '../../../platform/breakpoints';
import { Frames } from '../../../platform/frames';
import { Copy } from '../../../platform/i18n/copy';
import { LayoutState } from '../../../platform/layout-state';
import { mediaMatches, mediaQuery, onMediaChange } from '../../../platform/media-query';
import { ThemeStore } from '../../../platform/theme-store';
import { scheduleTimeout } from '../../../platform/timers';
import { Visibility } from '../../../platform/visibility';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { fitBounds, screenToWorld, worldToScreen, zoomAtPoint } from '../../../render/canvas/camera';
import { computeSnapGuides } from '../../../render/canvas/geometry';
import { MAX_WORLD_COORD } from '../../../render/canvas/spatial-grid';
import type {
  Camera,
  DraftConnector,
  ResizeHandle,
  SceneRenderer,
  SnapGuide,
} from '../../../render/canvas/types';
import { CdkOverlayOrigin } from '@angular/cdk/overlay';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { Notice } from '../../../ui/notice/notice';
import { Popover, type PopoverDismissal } from '../../../ui/popover/popover';
import { SegmentedToggle, type SegmentedToggleOption } from '../../../ui/segmented-toggle/segmented-toggle';
import { Select } from '../../../ui/select/select';
import type { SelectOption } from '../../../ui/select/select.model';
import { CanvasCardPicker, type PickedRoomCard } from './canvas-card-picker';
import { CanvasInspector } from './canvas-inspector';
import { CanvasOutline } from './canvas-outline';
import { CanvasStore, type CanvasTool, type CanvasViewMode } from './canvas-store';
import { buildRendererStrings, resolveCanvasTheme } from './canvas-theme';
import { Tooltip } from '../../../ui/tooltip/tooltip';
import { WorkNav } from '../side-pane/work-nav';

type GestureState =
  | { readonly kind: 'none' }
  | { readonly kind: 'pan'; readonly startX: number; readonly startY: number; readonly camX: number; readonly camY: number }
  | { readonly kind: 'drag'; readonly startWX: number; readonly startWY: number; readonly ids: ReadonlySet<string> }
  | {
      readonly kind: 'resize';
      readonly id: string;
      readonly handle: ResizeHandle;
      readonly startWX: number;
      readonly startWY: number;
      readonly orig: WorldRect;
    }
  | { readonly kind: 'marquee'; readonly startWX: number; readonly startWY: number }
  | { readonly kind: 'connect'; readonly fromId: string };

@Component({
  selector: 'mr-canvas-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Button,
    CdkOverlayOrigin,
    Icon,
    Notice,
    Popover,
    Select,
    SegmentedToggle,
    CanvasInspector,
    CanvasCardPicker,
    CanvasOutline,
    Tooltip,
    WorkNav,
  ],
  providers: [CanvasStore],
  templateUrl: './canvas-panel.html',
  styleUrl: './canvas-panel.css',
  host: {
    '[hidden]': '!isOpen()',
    '[class.is-maximized]': 'isOpen() && maximized()',
  },
})
export class CanvasPanel {
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly plane = inject(DATA_PLANE);
  private readonly frames = inject(Frames);
  private readonly i18n = inject(TranslationService);
  private readonly loadFailure = inject(LoadFailure, { optional: true });
  private readonly copy = inject(Copy);
  private readonly themeStore = inject(ThemeStore);
  private readonly visibility = inject(Visibility);
  private readonly sidePanel = inject(SidePanelStore, { optional: true });
  protected readonly layout = inject(LayoutState);
  protected readonly store = inject(CanvasStore);

  protected readonly t = this.copy.select('canvas');

  readonly roomId = input.required<string>();
  readonly open = input<boolean | undefined>(undefined);
  readonly initialCanvasId = input<string | undefined>(undefined);
  readonly isRestore = input<boolean | undefined>(undefined);
  readonly maximized = model<boolean>(false);

  readonly closed = output();
  readonly restoredMissing = output();
  readonly activeCanvasChanged = output<string>();
  readonly maximizeToggled = output();
  readonly openTask = output<string>();
  readonly openDecision = output<string>();
  readonly openDocument = output<string>();
  readonly openMessage = output<string>();

  protected readonly isOpen = computed(() => this.open() ?? this.sidePanel?.kind() === 'canvas');

  private readonly stageEl = viewChild<ElementRef<HTMLElement>>('stageEl');
  private readonly sceneCanvasEl = viewChild<ElementRef<HTMLCanvasElement>>('sceneCanvas');
  private readonly overlayCanvasEl = viewChild<ElementRef<HTMLCanvasElement>>('overlayCanvas');
  private readonly editorEl = viewChild<ElementRef<HTMLTextAreaElement>>('editorEl');
  private readonly zoomLabelEl = viewChild<ElementRef<HTMLElement>>('zoomLabelEl');
  private readonly archiveBtnEl = viewChild<ElementRef<HTMLButtonElement>>('archiveBtn');
  private readonly archiveCancelBtnEl = viewChild<ElementRef<HTMLButtonElement>>('archiveCancelBtn');
  private readonly connectPopEl = viewChild<ElementRef<HTMLElement>>('connectPopEl');

  protected readonly pickerOpen = signal(false);
  protected readonly renaming = signal(false);
  protected readonly renameDraft = signal('');
  protected readonly confirmingArchive = signal(false);
  protected readonly connectMenuFromId = signal<string | null>(null);
  protected readonly connectMenuTargetId = signal<string | null>(null);
  protected readonly editorDraft = signal('');
  protected readonly zoomPct = signal(100);

  protected readonly canvasOptions = computed<readonly SelectOption[]>(() =>
    this.store.canvases().map(c => ({ value: c.id, label: c.title }))
  );

  protected readonly viewOptions = computed<readonly SegmentedToggleOption<CanvasViewMode>[]>(() => [
    { value: 'canvas', label: this.t().viewCanvas },
    { value: 'outline', label: this.t().viewOutline },
  ]);

  protected readonly connectTargetOptions = computed<readonly SelectOption[]>(() => {
    const fromId = this.connectMenuFromId();
    if (!fromId) return [];
    const kinds = this.t().outline.kinds;
    return this.store
      .objects()
      .filter(o => o.id !== fromId && o.kind !== 'connector')
      .map(o => {
        const title = typeof o.title === 'string' ? o.title : '';
        const text = typeof o.text === 'string' ? o.text : '';
        return {
          value: o.id,
          label: `${kinds[o.kind]}: ${(title || text || o.id).slice(0, 48)}`,
        };
      });
  });

  protected readonly moveBanner = computed(() => {
    const off = this.store.moveOffset();
    return this.copy.format(this.t().outline.moveModeActive, { dx: off.dx, dy: off.dy });
  });

  protected readonly statusNotice = computed<string | null>(() => {
    const status = this.store.status();
    const s = this.t().status;
    if (status === 'ready') {
      const unsupported = this.store.unsupportedPeerCount();
      if (unsupported <= 0) return null;
      return this.copy.plural(s.peersWithoutCanvas, unsupported, { n: unsupported });
    }
    if (status === 'host-needs-update') return s.hostNeedsUpdate;
    if (status === 'waiting-epoch') return s.waitingKey;
    if (status === 'waiting-roster') return s.waitingRoster;
    if (status === 'unavailable') return s.unavailable;
    return s.loading;
  });

  // Plain fields (not signals) for high-frequency camera/gesture state so pointermove triggers 0 Angular CD passes!
  private renderer: SceneRenderer | null = null;
  private mountedSceneCanvas: HTMLCanvasElement | null = null;
  private mountGeneration = 0;
  private rendererModulePromise: Promise<typeof import('../../../render/canvas/scene-renderer')> | null = null;
  private readonly i18nReadyPromise: Promise<void>;
  private wasOpen = false;
  private wasVisible = true;
  private camera: Camera = { x: -160, y: -120, zoom: 1 };
  private viewportWidth = 800;
  private viewportHeight = 600;
  private gesture: GestureState = { kind: 'none' };
  private spacePanning = false;
  private hoverId: string | null = null;
  private marqueeRect: WorldRect | null = null;
  private draftConnector: DraftConnector | null = null;
  private snapGuides: readonly SnapGuide[] = [];
  private draggingIds: ReadonlySet<string> = new Set();
  private dragDx = 0;
  private dragDy = 0;
  private resizePreview: { id: string; rect: WorldRect } | null = null;
  private activePointers = new Map<number, { x: number; y: number }>();
  private pinchStartDist = 0;
  private pinchStartZoom = 1;
  private isComposing = false;
  private cancelFrame: (() => void) | null = null;
  private cancelCursorFrame: (() => void) | null = null;
  private pendingCursorWorld: { readonly x: number; readonly y: number } | null = null;
  private lastCursorSentAt = 0;
  private cancelExpiryTimer: (() => void) | null = null;
  private surfaceDetachers: (() => void)[] = [];
  private livePortToken = 0;
  private connectedLiveKey: { readonly roomId: string; readonly canvasId: string } | null = null;
  private connectedLivePort: MessagePort | null = null;
  private pendingLiveKey: { readonly roomId: string; readonly canvasId: string } | null = null;
  private loadedRoomId: string | null = null;

  constructor() {
    this.i18nReadyPromise = this.i18n
      .ensureNamespaces(['canvas'])
      .then(() => undefined)
      .catch((err: unknown) => {
        this.loadFailure?.fromChunk(err);
      });

    // Re-acquire livePort after tab hidden -> visible via a single visibility path (R3-S1).
    const handleVisibilityChange = (visible: boolean): void => {
      this.wasVisible = visible;
      if (!visible) {
        this.stopLiveCursor();
        // Plane already closed its side on hidden; drop our local reference without releasing by key.
        this.livePortToken++;
        this.cancelExpiryTimer?.();
        this.cancelExpiryTimer = null;
        this.renderer?.detachLivePort();
        this.connectedLiveKey = null;
        this.connectedLivePort = null;
        this.pendingLiveKey = null;
        return;
      }
      if (this.isOpen() && this.store.viewMode() === 'canvas') {
        const id = this.store.activeCanvasId();
        if (id) void this.connectLivePort(this.roomId(), id, true);
      }
    };

    const detachPlaneVis = this.plane.onVisibility?.(handleVisibilityChange);

    if (!detachPlaneVis) {
      effect(() => {
        const visible = this.visibility.visible();
        if (visible !== this.wasVisible) {
          this.wasVisible = visible;
          untracked(() => {
            handleVisibilityChange(visible);
          });
        }
      });
    }

    // Clear previous room's in-memory state immediately on room change (even while closed, N-1) without touching the adapter.
    effect(() => {
      const roomId = this.roomId();
      if (this.loadedRoomId && this.loadedRoomId !== roomId) {
        this.loadedRoomId = null;
        untracked(() => {
          this.detachLivePort();
          this.store.clearRoom();
        });
      }
    });

    // Load room canvases ONLY while the panel is open so visiting rooms while closed never auto-creates canvases (R2-S2).
    effect(() => {
      const roomId = this.roomId();
      const isOpen = this.isOpen();
      if (!isOpen || !roomId) return;
      if (this.loadedRoomId === roomId) return;
      this.loadedRoomId = roomId;
      const preferred = untracked(() => this.initialCanvasId() ?? this.sidePanel?.panel().canvasId);
      const restore = untracked(() => this.isRestore() ?? Boolean(this.sidePanel?.panel().restored));
      untracked(() => {
        void this.i18nReadyPromise.then(() => {
          if (!this.isOpen() || this.roomId() !== roomId) {
            if (this.loadedRoomId === roomId) this.loadedRoomId = null;
            return;
          }
          return this.store.loadRoom(roomId, preferred, { isRestore: restore }).then(res => {
            if (res.restoredMissing) {
              // Reset loadedRoomId so opening Canvas again in this room loads cleanly (R3-S3).
              if (this.loadedRoomId === roomId) this.loadedRoomId = null;
              this.sidePanel?.closeWithoutSaving();
              this.restoredMissing.emit();
            }
          });
        });
      });
    });

    effect(() => {
      const id = this.store.activeCanvasId();
      const roomId = this.roomId();
      const isOpen = this.isOpen();
      const mode = this.store.viewMode();
      if (!id || !isOpen) return;
      untracked(() => {
        this.sidePanel?.setCanvasId(id);
        this.activeCanvasChanged.emit(id);
        if (mode === 'canvas') {
          void this.connectLivePort(roomId, id);
        }
      });
    });

    // Push committed scene changes to renderer on demand.
    effect(() => {
      const objects = this.store.objects();
      const cards = this.store.resolvedCards();
      this.renderer?.setScene(objects, cards);
      if (untracked(() => this.isOpen())) this.scheduleFlush();
    });

    // Push selection & keyboard Move mode preview to overlay layer only.
    effect(() => {
      const sel = this.store.selectedIds();
      const moveMode = this.store.moveMode();
      const offset = this.store.moveOffset();
      if (moveMode && sel.size > 0) {
        this.draggingIds = sel;
        this.dragDx = offset.dx;
        this.dragDy = offset.dy;
      } else if (this.gesture.kind !== 'drag') {
        this.draggingIds = new Set();
        this.dragDx = 0;
        this.dragDy = 0;
      }
      if (untracked(() => this.isOpen())) this.pushOverlay();
    });

    // Sync editing id to renderer (hides drawn text while DOM textarea covers it).
    effect(() => {
      const editId = this.store.editingId();
      this.renderer?.setEditingId(editId);
      if (untracked(() => this.isOpen())) this.scheduleFlush();
      if (editId) {
        afterNextRender(() => {
          this.positionEditorOverlay();
          this.editorEl()?.nativeElement.focus({ preventScroll: true });
        }, { injector: this.injector });
      }
    });

    // Sync theme & locale strings on change (a switch between dark palettes included).
    effect(() => {
      this.themeStore.appearance();
      const copy = this.t();
      if (!this.renderer) return;
      this.renderer.setTheme(resolveCanvasTheme(this.doc));
      this.renderer.setStrings(buildRendererStrings(copy));
      if (untracked(() => this.isOpen())) this.scheduleFlush();
    });

    // Manage panel open/close teardown (S1) and Canvas/Outline view remounting (B2).
    effect(() => {
      const mode = this.store.viewMode();
      const isOpen = this.isOpen();
      if (!isOpen) {
        if (untracked(() => this.maximized())) {
          untracked(() => { this.maximized.set(false); });
        }
        if (this.wasOpen) {
          this.wasOpen = false;
          this.teardownActiveSurface();
          this.store.pause();
        }
        return;
      }

      if (!this.wasOpen) {
        this.wasOpen = true;
        this.store.resume(untracked(() => this.roomId()));
      }

      if (mode === 'canvas') {
        afterNextRender(() => {
          void this.mountRenderer();
        }, { injector: this.injector });
      } else {
        // Outline view destroys the <canvas> elements; stop live-lane drawing & detach surface listeners cleanly (R2-S1).
        this.cancelFrame?.();
        this.cancelFrame = null;
        this.detachLivePort();
        this.detachSurfaceListeners();
      }
    });

    this.destroyRef.onDestroy(() => {
      detachPlaneVis?.();
      this.mountGeneration++;
      this.cancelFrame?.();
      this.cancelFrame = null;
      this.detachLivePort();
      this.detachSurfaceListeners();
      this.renderer?.dispose();
      this.renderer = null;
      this.mountedSceneCanvas = null;
    });
  }

  protected onSelectCanvas(canvasId: string | null): void {
    if (!canvasId || canvasId === this.store.activeCanvasId()) return;
    void this.store.selectCanvas(canvasId);
  }

  protected createNewCanvas(): void {
    void this.store.createCanvas();
  }

  protected startRename(): void {
    this.renameDraft.set(this.store.activeCanvas()?.title ?? '');
    this.renaming.set(true);
  }

  protected onRenameInput(event: Event): void {
    this.renameDraft.set((event.target as HTMLInputElement).value);
  }

  protected async submitRename(event: Event): Promise<void> {
    event.preventDefault();
    const next = this.renameDraft().trim();
    this.renaming.set(false);
    if (next) await this.store.renameActiveCanvas(next);
  }

  protected startArchive(): void {
    this.confirmingArchive.set(true);
    afterNextRender(() => {
      this.archiveCancelBtnEl()?.nativeElement.focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  protected cancelArchive(): void {
    this.confirmingArchive.set(false);
    afterNextRender(() => {
      this.archiveBtnEl()?.nativeElement.focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  protected confirmArchive(): void {
    this.confirmingArchive.set(false);
    void this.store.archiveActiveCanvas().then(() => {
      afterNextRender(() => {
        const focusTarget = this.archiveBtnEl()?.nativeElement ?? this.stageEl()?.nativeElement;
        focusTarget?.focus({ preventScroll: true });
      }, { injector: this.injector });
    });
  }

  protected onPickerClosed(): void {
    this.pickerOpen.set(false);
    this.stageEl()?.nativeElement.focus({ preventScroll: true });
  }

  /** A press elsewhere leaves the focus where it went; Escape (outside the search) goes back to the canvas. */
  protected onPickerDismissed(reason: PopoverDismissal): void {
    if (reason === 'escape') {
      this.onPickerClosed();
    } else {
      this.pickerOpen.set(false);
    }
  }

  protected onViewModeChange(mode: CanvasViewMode): void {
    this.store.setViewMode(mode);
  }

  protected pickTool(tool: CanvasTool): void {
    this.store.setTool(tool);
    if (tool !== 'select') this.pickerOpen.set(false);
  }

  protected pickShape(shape: CanvasShapeKind): void {
    this.store.setShapeKind(shape);
  }

  protected togglePicker(): void {
    this.pickerOpen.update(v => !v);
  }

  protected async addNoteAtCenter(): Promise<void> {
    const c = this.viewportCenterWorld();
    const obj = await this.store.addNote(c.x - 110, c.y - 70);
    if (obj) this.openInlineEditor(obj.id);
  }

  protected async onRoomCardPicked(card: PickedRoomCard): Promise<void> {
    this.pickerOpen.set(false);
    const c = this.viewportCenterWorld();
    await this.store.addCard(card.ref, c.x - 128, c.y - 52);
    this.store.setTool('select');
  }

  protected onColorPicked(color: CanvasColorPreset): void {
    void this.store.updateSelectedColor(color);
  }

  protected onTextSizePicked(size: CanvasTextSize): void {
    void this.store.updateSelectedTextSize(size);
  }

  protected closePanel(): void {
    this.maximized.set(false);
    this.sidePanel?.close();
    this.closed.emit();
  }

  protected toggleMaximize(): void {
    this.maximized.set(!this.maximized());
    this.maximizeToggled.emit();
  }

  protected onOpenCardRef(ref: CanvasCardRef): void {
    if (ref.kind === 'task') {
      this.sidePanel?.openWork({ kind: 'task', key: ref.id });
      this.openTask.emit(ref.id);
    } else if (ref.kind === 'decision') {
      this.sidePanel?.openWork({ kind: 'decision', key: ref.id });
      this.openDecision.emit(ref.id);
    } else if (ref.kind === 'document') {
      this.sidePanel?.openDocuments();
      this.openDocument.emit(ref.id);
    } else {
      this.openMessage.emit(ref.id);
    }
  }

  protected openConnectMenu(fromId: string): void {
    this.connectMenuFromId.set(fromId);
    const first = this.store.objects().find(o => o.id !== fromId && o.kind !== 'connector');
    this.connectMenuTargetId.set(first?.id ?? null);
    afterNextRender(() => {
      const pop = this.connectPopEl()?.nativeElement;
      if (!pop) return;
      const focusable = pop.querySelector<HTMLElement>('button, [tabindex="0"], input, select');
      (focusable ?? pop).focus({ preventScroll: true });
    }, { injector: this.injector });
  }

  protected async confirmConnectMenu(): Promise<void> {
    const fromId = this.connectMenuFromId();
    const toId = this.connectMenuTargetId();
    this.connectMenuFromId.set(null);
    this.connectMenuTargetId.set(null);
    if (fromId && toId) {
      await this.store.addConnector(fromId, toId);
    }
    this.stageEl()?.nativeElement.focus({ preventScroll: true });
  }

  protected cancelConnectMenu(): void {
    this.connectMenuFromId.set(null);
    this.connectMenuTargetId.set(null);
    this.stageEl()?.nativeElement.focus({ preventScroll: true });
  }

  protected zoomIn(): void {
    this.applyCamera(zoomAtPoint(this.camera, this.camera.zoom * 1.25, this.viewportWidth / 2, this.viewportHeight / 2));
  }

  protected zoomOut(): void {
    this.applyCamera(zoomAtPoint(this.camera, this.camera.zoom / 1.25, this.viewportWidth / 2, this.viewportHeight / 2));
  }

  protected zoomReset(): void {
    this.applyCamera(zoomAtPoint(this.camera, 1, this.viewportWidth / 2, this.viewportHeight / 2));
  }

  protected zoomFit(): void {
    const bounds = this.renderer?.contentBounds() ?? this.computeSafeContentBounds();
    if (!bounds) {
      this.applyCamera({ x: -this.viewportWidth / 2, y: -this.viewportHeight / 2, zoom: 1 });
      return;
    }
    this.applyCamera(
      fitBounds(bounds, { width: this.viewportWidth, height: this.viewportHeight }, 56)
    );
  }

  private computeSafeContentBounds(): WorldRect | null {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let found = false;
    for (const o of this.store.objects()) {
      if (
        o.kind === 'connector' ||
        !Number.isFinite(o.x) ||
        !Number.isFinite(o.y) ||
        !Number.isFinite(o.w) ||
        !Number.isFinite(o.h) ||
        Math.abs(o.x) > MAX_WORLD_COORD ||
        Math.abs(o.y) > MAX_WORLD_COORD
      ) {
        continue;
      }
      const w = Math.max(1, Math.min(MAX_WORLD_COORD, o.w));
      const h = Math.max(1, Math.min(MAX_WORLD_COORD, o.h));
      if (o.x < minX) minX = o.x;
      if (o.y < minY) minY = o.y;
      if (o.x + w > maxX) maxX = o.x + w;
      if (o.y + h > maxY) maxY = o.y + h;
      found = true;
    }
    return found ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY } : null;
  }

  protected onGoToObject(id: string): void {
    const obj = this.store.objects().find(o => o.id === id);
    this.store.selectOnly(id);
    this.store.setViewMode('canvas');
    if (
      obj &&
      obj.kind !== 'connector' &&
      Number.isFinite(obj.x) &&
      Number.isFinite(obj.y) &&
      Number.isFinite(obj.w) &&
      Number.isFinite(obj.h) &&
      Math.abs(obj.x) <= MAX_WORLD_COORD &&
      Math.abs(obj.y) <= MAX_WORLD_COORD
    ) {
      const cx = obj.x + obj.w / 2;
      const cy = obj.y + obj.h / 2;
      const nextZoom = Math.max(this.camera.zoom, 0.8);
      this.applyCamera({
        x: cx - this.viewportWidth / (2 * nextZoom),
        y: cy - this.viewportHeight / (2 * nextZoom),
        zoom: nextZoom,
      });
    }
    afterNextRender(() => {
      if (!this.store.editingId()) {
        this.stageEl()?.nativeElement.focus({ preventScroll: true });
      }
    }, { injector: this.injector });
  }

  protected onEditFromOutline(id: string): void {
    this.onGoToObject(id);
    afterNextRender(() => {
      this.openInlineEditor(id);
    }, { injector: this.injector });
  }

  protected onEditorCompositionStart(): void {
    this.isComposing = true;
  }

  protected onEditorCompositionEnd(event: Event): void {
    this.isComposing = false;
    this.editorDraft.set((event.target as HTMLTextAreaElement).value);
  }

  protected onEditorInput(event: Event): void {
    if (this.isComposing) return;
    this.editorDraft.set((event.target as HTMLTextAreaElement).value);
  }

  protected onEditorKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && !this.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      void this.commitInlineEditor();
    }
  }

  protected async commitInlineEditor(): Promise<void> {
    if (this.isComposing) return;
    const id = this.store.editingId();
    if (!id) return;
    const draft = this.editorDraft();
    this.store.setEditingId(null);
    await this.store.updateObjectText(id, draft);
  }

  private openInlineEditor(id: string): void {
    const obj = this.store.objects().find(o => o.id === id);
    if (!obj || obj.locked || obj.kind === 'card') return;
    // Below 50% zoom, zoom to 100% around the object before opening the editor (03 §3.3).
    if (this.camera.zoom < 0.5 && obj.kind !== 'connector') {
      const cx = obj.x + obj.w / 2;
      const cy = obj.y + obj.h / 2;
      this.applyCamera({
        x: cx - this.viewportWidth / 2,
        y: cy - this.viewportHeight / 2,
        zoom: 1,
      });
    }
    const rawTitle = typeof obj.title === 'string' ? obj.title : '';
    const rawLabel = typeof obj.label === 'string' ? obj.label : '';
    const rawText = typeof obj.text === 'string' ? obj.text : '';
    const currentText = obj.kind === 'frame' ? rawTitle : obj.kind === 'connector' ? (rawLabel || rawText) : rawText;
    this.editorDraft.set(currentText);
    this.store.setEditingId(id);
  }

  private positionEditorOverlay(): void {
    const ta = this.editorEl()?.nativeElement;
    const id = this.store.editingId();
    if (!ta || !id) return;
    const obj = this.store.objects().find(o => o.id === id);
    if (!obj || obj.kind === 'connector') return;
    const tl = worldToScreen(this.camera, obj.x, obj.y);
    const w = Math.max(120, Math.round(obj.w * this.camera.zoom));
    const h = Math.max(44, Math.round((obj.kind === 'frame' ? 40 : obj.h) * this.camera.zoom));
    ta.style.transform = `translate3d(${String(Math.round(tl.x))}px, ${String(Math.round(tl.y))}px, 0)`;
    ta.style.inlineSize = `${String(w)}px`;
    ta.style.blockSize = `${String(h)}px`;
  }

  private detachLivePort(): void {
    this.livePortToken++;
    this.cancelExpiryTimer?.();
    this.cancelExpiryTimer = null;
    this.renderer?.detachLivePort();
    const key = this.connectedLiveKey;
    const port = this.connectedLivePort;
    this.connectedLiveKey = null;
    this.stopLiveCursor();
    this.connectedLivePort = null;
    this.pendingLiveKey = null;
    if (key) {
      this.plane.releaseLivePort?.(key.roomId, key.canvasId, port ?? undefined);
    }
  }

  private stopLiveCursor(): void {
    this.cancelCursorFrame?.();
    this.cancelCursorFrame = null;
    this.pendingCursorWorld = null;
  }

  /** Forwards rAF-coalesced, ~30 Hz throttled world cursor coordinates over the live lane (S1). */
  private queueLiveCursor(world: { readonly x: number; readonly y: number }): void {
    if (!this.isOpen() || !this.wasVisible || this.store.viewMode() !== 'canvas' || !this.store.canEdit()) return;
    if (!this.store.adapter.sendLiveCursor) return;
    this.pendingCursorWorld = world;
    if (this.cancelCursorFrame) return;
    this.cancelCursorFrame = this.frames.next(() => {
      this.cancelCursorFrame = null;
      if (!this.isOpen() || !this.wasVisible || this.store.viewMode() !== 'canvas' || !this.store.canEdit()) {
        this.pendingCursorWorld = null;
        return;
      }
      const pt = this.pendingCursorWorld;
      const roomId = this.roomId();
      const canvasId = this.store.activeCanvasId();
      if (!pt || !roomId || !canvasId) return;
      const now = Date.now();
      if (this.lastCursorSentAt > 0 && now - this.lastCursorSentAt < 33) return;
      this.pendingCursorWorld = null;
      this.lastCursorSentAt = now;
      this.store.adapter.sendLiveCursor?.(roomId, canvasId, {
        sessionId: '',
        memberId: '',
        name: '',
        colorIndex: 0,
        x: Math.round(pt.x),
        y: Math.round(pt.y),
      });
    });
  }

  private teardownActiveSurface(): void {
    this.mountGeneration++;
    this.cancelFrame?.();
    this.cancelFrame = null;
    this.detachLivePort();
    this.detachSurfaceListeners();
    this.gesture = { kind: 'none' };
    this.activePointers.clear();
  }

  private async mountRenderer(): Promise<void> {
    if (!this.isOpen() || this.store.viewMode() !== 'canvas') return;
    const stage = this.stageEl()?.nativeElement;
    const sceneCanvas = this.sceneCanvasEl()?.nativeElement;
    const overlayCanvas = this.overlayCanvasEl()?.nativeElement;
    if (!stage || !sceneCanvas || !overlayCanvas) return;

    this.attachSurfaceListeners(stage);

    // If the <canvas> elements are the exact same connected DOM nodes, reuse the renderer & re-acquire livePort if needed.
    if (this.renderer && this.mountedSceneCanvas === sceneCanvas && sceneCanvas.isConnected) {
      this.syncViewportSize(stage);
      const activeId = this.store.activeCanvasId();
      if (activeId) void this.connectLivePort(this.roomId(), activeId);
      this.scheduleFlush();
      return;
    }

    // Canvas DOM nodes were destroyed and recreated (e.g. Canvas -> Outline -> Canvas, B2): dispose old renderer cleanly!
    if (this.renderer) {
      this.detachLivePort();
      this.renderer.dispose();
      this.renderer = null;
      this.mountedSceneCanvas = null;
    }

    const gen = ++this.mountGeneration;
    // Lazy dynamic import splits the Canvas2D renderer into its own chunk (< 20 KiB gz).
    this.rendererModulePromise ??= import('../../../render/canvas/scene-renderer');
    const [{ createSceneRenderer }] = await Promise.all([this.rendererModulePromise, this.i18nReadyPromise]);
    if (gen !== this.mountGeneration || !this.isOpen() || this.store.viewMode() !== 'canvas') return;
    const curStage = this.stageEl()?.nativeElement;
    const curScene = this.sceneCanvasEl()?.nativeElement;
    const curOverlay = this.overlayCanvasEl()?.nativeElement;
    if (!curStage || !curScene || !curOverlay || curScene !== sceneCanvas || !curScene.isConnected) return;

    const renderer = createSceneRenderer(
      curScene,
      curOverlay,
      resolveCanvasTheme(this.doc),
      buildRendererStrings(this.t()),
      () => {
        if (this.isOpen() && this.store.viewMode() === 'canvas') this.scheduleFlush();
      }
    );
    this.renderer = renderer;
    this.mountedSceneCanvas = curScene;
    this.syncViewportSize(curStage);
    renderer.setCamera(this.camera);
    renderer.setScene(this.store.objects(), this.store.resolvedCards());
    renderer.setEditingId(this.store.editingId());
    this.pushOverlay();

    const activeId = this.store.activeCanvasId();
    if (activeId) {
      void this.connectLivePort(this.roomId(), activeId, true);
    }
  }

  private async connectLivePort(roomId: string, canvasId: string, force = false): Promise<void> {
    if (!this.renderer || !this.isOpen() || this.store.viewMode() !== 'canvas') return;
    if (!force) {
      if (this.connectedLiveKey?.roomId === roomId && this.connectedLiveKey.canvasId === canvasId) {
        return;
      }
      if (this.pendingLiveKey?.roomId === roomId && this.pendingLiveKey.canvasId === canvasId) {
        return;
      }
    }
    if (this.connectedLiveKey) {
      this.detachLivePort();
    }
    const token = ++this.livePortToken;
    this.pendingLiveKey = { roomId, canvasId };
    const port = await this.plane.livePort(roomId, canvasId);
    if (token !== this.livePortToken) {
      // A newer connect or detach superseded this call: close our end and release ONLY this specific port (R4-S1).
      port.close();
      this.plane.releaseLivePort?.(roomId, canvasId, port);
      return;
    }
    this.pendingLiveKey = null;
    if (!this.isOpen() || this.store.viewMode() !== 'canvas') {
      port.close();
      this.plane.releaseLivePort?.(roomId, canvasId, port);
      return;
    }
    this.connectedLiveKey = { roomId, canvasId };
    this.connectedLivePort = port;
    this.renderer.attachLivePort(port);
  }

  private syncViewportSize(stage: HTMLElement, entry?: ResizeObserverEntry): void {
    const rect = stage.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width || 640));
    const height = Math.max(1, Math.round(rect.height || 480));
    const win = this.doc.defaultView;
    // WebKit omits `devicePixelContentBoxSize` at runtime even though lib.dom types it as required (NB1).
    const boxes = (entry as { readonly devicePixelContentBoxSize?: readonly ResizeObserverSize[] } | undefined)
      ?.devicePixelContentBoxSize;
    const deviceBox = boxes && boxes.length > 0 ? boxes[0] : undefined;
    const dpr =
      deviceBox && width > 0
        ? deviceBox.inlineSize / width
        : (win?.devicePixelRatio ?? 1);
    const coarse = mediaMatches(win, COARSE_POINTER);
    this.viewportWidth = width;
    this.viewportHeight = height;
    this.renderer?.resize({ width, height, dpr, coarse });
    this.positionEditorOverlay();
  }

  private attachSurfaceListeners(stage: HTMLElement): void {
    this.detachSurfaceListeners();

    const onPointerDown = (e: PointerEvent): void => { this.handlePointerDown(stage, e); };
    const onPointerMove = (e: PointerEvent): void => { this.handlePointerMove(stage, e); };
    const onPointerUp = (e: PointerEvent): void => { this.handlePointerUp(stage, e); };
    const onPointerLeave = (): void => { this.stopLiveCursor(); };
    const onWheel = (e: WheelEvent): void => { this.handleWheel(stage, e); };
    const onDblClick = (e: MouseEvent): void => { this.handleDblClick(stage, e); };
    const onKeyDown = (e: KeyboardEvent): void => { this.handleKeyDown(stage, e); };
    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.code === 'Space') this.spacePanning = false;
    };

    stage.addEventListener('pointerdown', onPointerDown);
    stage.addEventListener('pointermove', onPointerMove);
    stage.addEventListener('pointerup', onPointerUp);
    stage.addEventListener('pointercancel', onPointerUp);
    stage.addEventListener('pointerleave', onPointerLeave);
    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('dblclick', onDblClick);
    stage.addEventListener('keydown', onKeyDown);
    stage.addEventListener('keyup', onKeyUp);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(entries => {
        this.syncViewportSize(stage, entries[0]);
        this.scheduleFlush();
      });
      try {
        ro.observe(stage, { box: 'device-pixel-content-box' });
      } catch {
        ro.observe(stage);
      }
    }

    // Watch DPR changes when moving windows across displays (N2, 03 §2.7).
    let dprCleanup: (() => void) | null = null;
    const win = this.doc.defaultView;
    const armDprWatch = (): void => {
      dprCleanup?.();
      dprCleanup = null;
      const mql = mediaQuery(win, `(resolution: ${String(win?.devicePixelRatio || 1)}dppx)`);
      if (!mql) return;
      dprCleanup = onMediaChange(mql, () => {
        this.syncViewportSize(stage);
        this.scheduleFlush();
        armDprWatch();
      });
    };
    armDprWatch();

    this.surfaceDetachers = [
      () => { stage.removeEventListener('pointerdown', onPointerDown); },
      () => { stage.removeEventListener('pointermove', onPointerMove); },
      () => { stage.removeEventListener('pointerup', onPointerUp); },
      () => { stage.removeEventListener('pointercancel', onPointerUp); },
      () => { stage.removeEventListener('pointerleave', onPointerLeave); },
      () => { stage.removeEventListener('wheel', onWheel); },
      () => { stage.removeEventListener('dblclick', onDblClick); },
      () => { stage.removeEventListener('keydown', onKeyDown); },
      () => { stage.removeEventListener('keyup', onKeyUp); },
      () => { ro?.disconnect(); },
      () => { dprCleanup?.(); },
    ];
  }

  private isSurfaceTarget(stage: HTMLElement, target: EventTarget | null): boolean {
    return (
      target === stage ||
      target === this.sceneCanvasEl()?.nativeElement ||
      target === this.overlayCanvasEl()?.nativeElement
    );
  }

  private detachSurfaceListeners(): void {
    for (const detach of this.surfaceDetachers) detach();
    this.surfaceDetachers = [];
  }

  private localCoords(stage: HTMLElement, e: { clientX: number; clientY: number }): { x: number; y: number } {
    const rect = stage.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  private handlePointerDown(stage: HTMLElement, e: PointerEvent): void {
    // Never intercept or capture pointers targeting UI chrome or the inline text editor inside the stage (B1).
    if (!this.isSurfaceTarget(stage, e.target)) return;

    if (this.store.editingId()) {
      void this.commitInlineEditor();
    }
    stage.focus({ preventScroll: true });

    const pt = this.localCoords(stage, e);
    this.activePointers.set(e.pointerId, pt);
    if (typeof stage.setPointerCapture === 'function') {
      try { stage.setPointerCapture(e.pointerId); } catch { /* synthetic events in tests */ }
    }

    // Two-finger touch pinch start.
    if (this.activePointers.size === 2) {
      const pts = [...this.activePointers.values()];
      this.pinchStartDist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      this.pinchStartZoom = this.camera.zoom;
      this.gesture = { kind: 'none' };
      return;
    }

    const tool = this.store.tool();
    if (e.button === 1 || this.spacePanning || tool === 'hand') {
      this.gesture = { kind: 'pan', startX: pt.x, startY: pt.y, camX: this.camera.x, camY: this.camera.y };
      return;
    }
    if (e.button !== 0) return;

    const world = screenToWorld(this.camera, pt.x, pt.y);

    // Placement tools: create immediately on click & revert to select (disabled until canvas is ready).
    if (tool === 'note' || tool === 'text' || tool === 'shape' || tool === 'frame') {
      if (!this.store.canEdit()) return;
    }
    if (tool === 'note') {
      void this.store.addNote(Math.round(world.x - 110), Math.round(world.y - 70)).then(obj => {
        this.store.setTool('select');
        if (obj) this.openInlineEditor(obj.id);
      });
      return;
    }
    if (tool === 'text') {
      void this.store.addText(Math.round(world.x - 110), Math.round(world.y - 24)).then(obj => {
        this.store.setTool('select');
        if (obj) this.openInlineEditor(obj.id);
      });
      return;
    }
    if (tool === 'shape') {
      void this.store.addShape(Math.round(world.x - 90), Math.round(world.y - 55)).then(() => {
        this.store.setTool('select');
      });
      return;
    }
    if (tool === 'frame') {
      void this.store.addFrame(Math.round(world.x - 220), Math.round(world.y - 160)).then(() => {
        this.store.setTool('select');
      });
      return;
    }

    const coarse = e.pointerType === 'touch';
    const hit = this.renderer?.hitTest(pt.x, pt.y, coarse) ?? { kind: 'none' };

    if (tool === 'connector') {
      if (hit.kind === 'object') {
        this.gesture = { kind: 'connect', fromId: hit.objectId };
        this.draftConnector = { fromId: hit.objectId, toX: world.x, toY: world.y };
        this.pushOverlay();
      }
      return;
    }

    if (hit.kind === 'handle') {
      const obj = this.store.objects().find(o => o.id === hit.objectId);
      if (obj) {
        this.gesture = {
          kind: 'resize',
          id: obj.id,
          handle: hit.handle,
          startWX: world.x,
          startWY: world.y,
          orig: { x: obj.x, y: obj.y, w: obj.w, h: obj.h },
        };
      }
      return;
    }

    if (hit.kind === 'object' || hit.kind === 'connector') {
      if (e.shiftKey) {
        this.store.toggleSelection(hit.objectId);
      } else if (!this.store.selectedIds().has(hit.objectId)) {
        this.store.selectOnly(hit.objectId);
      }
      if (hit.kind === 'object') {
        const movable = new Set(
          this.store
            .selectedObjects()
            .filter(o => !o.locked && o.kind !== 'connector')
            .map(o => o.id)
        );
        if (movable.size > 0) {
          this.gesture = { kind: 'drag', startWX: world.x, startWY: world.y, ids: movable };
        }
      }
      return;
    }

    // Empty space: touch one-finger pans (03 §3.2), mouse starts marquee selection.
    if (coarse) {
      this.gesture = { kind: 'pan', startX: pt.x, startY: pt.y, camX: this.camera.x, camY: this.camera.y };
      return;
    }
    this.store.clearSelection();
    this.gesture = { kind: 'marquee', startWX: world.x, startWY: world.y };
    this.marqueeRect = { x: world.x, y: world.y, w: 0, h: 0 };
    this.pushOverlay();
  }

  private handlePointerMove(stage: HTMLElement, e: PointerEvent): void {
    const pt = this.localCoords(stage, e);
    this.queueLiveCursor(screenToWorld(this.camera, pt.x, pt.y));
    if (this.activePointers.has(e.pointerId)) {
      this.activePointers.set(e.pointerId, pt);
    }

    // Pinch-to-zoom with two active touch pointers.
    if (this.activePointers.size === 2 && this.pinchStartDist > 0) {
      const pts = [...this.activePointers.values()];
      const dist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const nextZoom = this.pinchStartZoom * (dist / this.pinchStartDist);
      this.applyCamera(zoomAtPoint(this.camera, nextZoom, midX, midY));
      return;
    }

    if (this.gesture.kind === 'none') {
      if (this.renderer && this.store.tool() === 'select') {
        const hit = this.renderer.hitTest(pt.x, pt.y, false);
        const nextHover = hit.kind === 'object' ? hit.objectId : null;
        if (nextHover !== this.hoverId) {
          this.hoverId = nextHover;
          this.pushOverlay();
        }
      }
      return;
    }

    if (this.gesture.kind === 'pan') {
      const dx = (pt.x - this.gesture.startX) / this.camera.zoom;
      const dy = (pt.y - this.gesture.startY) / this.camera.zoom;
      this.applyCamera({ x: this.gesture.camX - dx, y: this.gesture.camY - dy, zoom: this.camera.zoom });
      return;
    }

    const world = screenToWorld(this.camera, pt.x, pt.y);

    if (this.gesture.kind === 'drag') {
      let dx = world.x - this.gesture.startWX;
      let dy = world.y - this.gesture.startWY;
      const firstId = [...this.gesture.ids][0];
      const primary = firstId ? this.store.objects().find(o => o.id === firstId) : undefined;
      if (primary) {
        const snapped = computeSnapGuides(
          { x: primary.x + dx, y: primary.y + dy, w: primary.w, h: primary.h },
          this.store.objects(),
          this.gesture.ids,
          8 / this.camera.zoom
        );
        dx += snapped.dx;
        dy += snapped.dy;
        this.snapGuides = snapped.guides;
      }
      this.draggingIds = this.gesture.ids;
      this.dragDx = dx;
      this.dragDy = dy;
      this.pushOverlay();
      return;
    }

    if (this.gesture.kind === 'resize') {
      const dx = world.x - this.gesture.startWX;
      const dy = world.y - this.gesture.startWY;
      const o = this.gesture.orig;
      let x = o.x;
      let y = o.y;
      let w = o.w;
      let h = o.h;
      if (this.gesture.handle.includes('e')) w = Math.max(48, o.w + dx);
      if (this.gesture.handle.includes('s')) h = Math.max(32, o.h + dy);
      if (this.gesture.handle.includes('w')) {
        const nw = Math.max(48, o.w - dx);
        x = o.x + (o.w - nw);
        w = nw;
      }
      if (this.gesture.handle.includes('n')) {
        const nh = Math.max(32, o.h - dy);
        y = o.y + (o.h - nh);
        h = nh;
      }
      this.resizePreview = { id: this.gesture.id, rect: { x, y, w, h } };
      this.marqueeRect = { x, y, w, h };
      this.pushOverlay();
      return;
    }

    if (this.gesture.kind === 'marquee') {
      this.marqueeRect = {
        x: this.gesture.startWX,
        y: this.gesture.startWY,
        w: world.x - this.gesture.startWX,
        h: world.y - this.gesture.startWY,
      };
      this.pushOverlay();
      return;
    }

    const hit = this.renderer?.hitTest(pt.x, pt.y, false);
    this.draftConnector = {
      fromId: this.gesture.fromId,
      toX: world.x,
      toY: world.y,
      targetId: hit?.kind === 'object' && hit.objectId !== this.gesture.fromId ? hit.objectId : null,
    };
    this.pushOverlay();
  }

  private handlePointerUp(stage: HTMLElement, e: PointerEvent): void {
    this.activePointers.delete(e.pointerId);
    if (this.activePointers.size < 2) {
      this.pinchStartDist = 0;
    }
    const g = this.gesture;
    this.gesture = { kind: 'none' };

    if (g.kind === 'drag') {
      const dx = this.dragDx;
      const dy = this.dragDy;
      this.draggingIds = new Set();
      this.dragDx = 0;
      this.dragDy = 0;
      this.snapGuides = [];
      this.pushOverlay();
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        void this.store.moveObjects(g.ids, dx, dy);
      }
      return;
    }

    if (g.kind === 'resize') {
      const preview = this.resizePreview;
      this.resizePreview = null;
      this.marqueeRect = null;
      this.pushOverlay();
      if (preview) {
        void this.store.resizeObject(preview.id, preview.rect);
      }
      return;
    }

    if (g.kind === 'marquee') {
      const rect = this.marqueeRect;
      this.marqueeRect = null;
      this.pushOverlay();
      if (rect && this.renderer && (Math.abs(rect.w) > 3 || Math.abs(rect.h) > 3)) {
        this.store.setSelection(this.renderer.queryMarquee(rect));
      }
      return;
    }

    if (g.kind === 'connect') {
      const pt = this.localCoords(stage, e);
      const hit = this.renderer?.hitTest(pt.x, pt.y, false);
      const targetId =
        this.draftConnector?.targetId ??
        (hit?.kind === 'object' && hit.objectId !== g.fromId ? hit.objectId : null);
      this.draftConnector = null;
      this.pushOverlay();
      if (targetId) {
        void this.store.addConnector(g.fromId, targetId).then(() => {
          this.store.setTool('select');
        });
      }
    }
  }

  private handleWheel(stage: HTMLElement, e: WheelEvent): void {
    if (!this.isSurfaceTarget(stage, e.target)) return;
    e.preventDefault();
    const pt = this.localCoords(stage, e);
    if (e.ctrlKey || e.metaKey) {
      const factor = Math.exp(-e.deltaY * 0.0025);
      this.applyCamera(zoomAtPoint(this.camera, this.camera.zoom * factor, pt.x, pt.y));
      return;
    }
    this.applyCamera({
      x: this.camera.x + e.deltaX / this.camera.zoom,
      y: this.camera.y + e.deltaY / this.camera.zoom,
      zoom: this.camera.zoom,
    });
  }

  private handleDblClick(stage: HTMLElement, e: MouseEvent): void {
    if (!this.isSurfaceTarget(stage, e.target)) return;
    const pt = this.localCoords(stage, e);
    const hit = this.renderer?.hitTest(pt.x, pt.y, false);
    if (!hit || hit.kind === 'none' || hit.kind === 'handle') return;
    const obj = this.store.objects().find(o => o.id === hit.objectId);
    if (!obj) return;
    if (obj.ref) {
      this.onOpenCardRef(obj.ref);
      return;
    }
    this.openInlineEditor(obj.id);
  }

  private handleKeyDown(stage: HTMLElement, e: KeyboardEvent): void {
    // Only handle canvas shortcuts when focus is directly on the stage surface, never on child controls/inputs (B3).
    if (e.target !== stage || this.store.editingId()) return;

    if (e.code === 'Space') {
      e.preventDefault();
      this.spacePanning = true;
      return;
    }

    if (this.store.moveMode()) {
      const step = e.shiftKey ? 64 : 16;
      if (e.key === 'ArrowLeft') { e.preventDefault(); this.store.nudgeMoveMode(-step, 0); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); this.store.nudgeMoveMode(step, 0); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); this.store.nudgeMoveMode(0, -step); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); this.store.nudgeMoveMode(0, step); return; }
      if (e.key === 'Enter') { e.preventDefault(); void this.store.commitMoveMode(); return; }
      if (e.key === 'Escape') { e.preventDefault(); this.store.cancelMoveMode(); return; }
    }

    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (mod && key === 'z') {
      e.preventDefault();
      if (e.shiftKey) void this.store.redo();
      else void this.store.undo();
      return;
    }
    if (mod && key === 'c') { e.preventDefault(); this.store.copySelected(); return; }
    if (mod && key === 'v') { e.preventDefault(); void this.store.paste(); return; }
    if (mod && key === 'd') { e.preventDefault(); void this.store.duplicateSelected(); return; }

    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      void this.store.deleteSelected();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      this.pickerOpen.set(false);
      this.store.clearSelection();
      return;
    }
    if (e.key === 'Enter') {
      const sel = this.store.selectedObjects();
      const first = sel.at(0);
      if (sel.length === 1 && first) {
        e.preventDefault();
        if (first.ref) this.onOpenCardRef(first.ref);
        else this.openInlineEditor(first.id);
      }
      return;
    }

    if (!mod) {
      if (key === 'v') { this.store.setTool('select'); return; }
      if (key === 'h') { this.store.setTool('hand'); return; }
      if (key === 'n') { this.store.setTool('note'); return; }
      if (key === 't') { this.store.setTool('text'); return; }
      if (key === 's') { this.store.setTool('shape'); return; }
      if (key === 'c') { this.store.setTool('connector'); return; }
      if (key === 'f') { this.store.setTool('frame'); return; }
      if (key === 'm' && this.store.selectedIds().size > 0) {
        e.preventDefault();
        this.store.startMoveMode();
        return;
      }
      if (e.key === '+' || e.key === '=') { e.preventDefault(); this.zoomIn(); return; }
      if (e.key === '-') { e.preventDefault(); this.zoomOut(); return; }
      if (e.shiftKey && e.key === '!') { e.preventDefault(); this.zoomFit(); }
    }
  }

  private viewportCenterWorld(): { x: number; y: number } {
    return screenToWorld(this.camera, this.viewportWidth / 2, this.viewportHeight / 2);
  }

  private applyCamera(next: Camera): void {
    this.camera = next;
    this.renderer?.setCamera(next);
    const pct = Math.round(next.zoom * 100);
    const label = this.zoomLabelEl()?.nativeElement;
    if (label) {
      label.textContent = `${String(pct)}%`;
    } else if (this.zoomPct() !== pct) {
      this.zoomPct.set(pct);
    }
    this.positionEditorOverlay();
    this.scheduleFlush();
  }

  private pushOverlay(): void {
    this.renderer?.setOverlay({
      selectedIds: this.store.selectedIds(),
      hoverId: this.hoverId,
      activeFocusId: null,
      marqueeRect: this.marqueeRect,
      draftConnector: this.draftConnector,
      snapGuides: this.snapGuides,
      draggingIds: this.draggingIds,
      dragDx: this.dragDx,
      dragDy: this.dragDy,
    });
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (!this.renderer || !this.isOpen() || this.store.viewMode() !== 'canvas' || this.cancelFrame) return;
    this.cancelFrame = this.frames.next(() => {
      this.cancelFrame = null;
      const r = this.renderer;
      if (!r || !this.isOpen() || this.store.viewMode() !== 'canvas') return;
      const res = r.flush(performance.now());
      if (res.animating) {
        this.scheduleFlush();
      } else {
        this.armExpiryTimer();
      }
    });
  }

  /** Arms one timer for the earliest remote cursor / agent hand TTL expiry so stale cursors clear on idle canvases (R2-S6). */
  private armExpiryTimer(): void {
    this.cancelExpiryTimer?.();
    this.cancelExpiryTimer = null;
    const r = this.renderer;
    if (!r || !this.isOpen() || this.store.viewMode() !== 'canvas') return;
    const nextExp = r.nextExpiryAt();
    if (nextExp === null) return;
    const waitMs = Math.max(16, Math.ceil(nextExp - performance.now()) + 20);
    this.cancelExpiryTimer = scheduleTimeout(() => {
      this.cancelExpiryTimer = null;
      const cur = this.renderer;
      if (!cur || !this.isOpen() || this.store.viewMode() !== 'canvas') return;
      if (cur.expireStale(performance.now())) {
        this.scheduleFlush();
      } else {
        this.armExpiryTimer();
      }
    }, waitMs);
  }

  /** Exposed for unit tests to inspect the active renderer without violating encapsulation. */
  getRendererForTest(): SceneRenderer | null {
    return this.renderer;
  }
}
