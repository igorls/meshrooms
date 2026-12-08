import type { TranslationNamespaces } from '@angular-translation-service/core';
import { CANVAS_COLOR_PRESETS, type CanvasColorPreset } from '../../../data-plane/canvas-contract';
import { REDUCED_MOTION } from '../../../platform/breakpoints';
import { mediaMatches } from '../../../platform/media-query';
import type { PresetPalette, RendererStrings, RendererTheme } from '../../../render/canvas/types';

function readVar(styles: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const val = styles?.getPropertyValue(name).trim();
  return val || fallback;
}

export function resolveCanvasTheme(doc: Document): RendererTheme {
  const win = doc.defaultView;
  const styles = win ? win.getComputedStyle(doc.documentElement) : null;
  const forcedColors = mediaMatches(win, '(forced-colors: active)');
  const reducedMotion = mediaMatches(win, REDUCED_MOTION);

  const presets = {} as Record<CanvasColorPreset, PresetPalette>;
  for (const key of CANVAS_COLOR_PRESETS) {
    presets[key] = {
      fill: readVar(styles, `--canvas-fill-${key}`, '#ffffff'),
      stroke: readVar(styles, `--canvas-stroke-${key}`, '#cdd5df'),
    };
  }

  const personColors: string[] = [];
  for (let i = 0; i < 8; i++) {
    personColors.push(readVar(styles, `--canvas-person-${String(i)}`, '#c2410c'));
  }

  return {
    surface: readVar(styles, '--color-surface', '#ffffff'),
    surfaceSoft: readVar(styles, '--color-surface-soft', '#f5f7fa'),
    gridDot: readVar(styles, '--color-border', '#e2e7ee'),
    text: readVar(styles, '--color-text', '#202b3b'),
    textMuted: readVar(styles, '--color-text-muted', '#626d7d'),
    textOnAccent: readVar(styles, '--color-text-on-accent', '#ffffff'),
    border: readVar(styles, '--color-border-control', '#cdd5df'),
    accent: readVar(styles, '--color-accent', '#285de5'),
    focus: readVar(styles, '--color-focus', '#5b85f2'),
    selectionFill: readVar(styles, '--canvas-selection-fill', 'rgba(40, 93, 229, 0.1)'),
    agent: readVar(styles, '--color-agent', '#1f6f5c'),
    agentSoft: readVar(styles, '--color-agent-soft', '#e8f3ef'),
    agentLine: readVar(styles, '--color-agent-line', '#b9d9cf'),
    cardTask: readVar(styles, '--color-accent', '#285de5'),
    cardDecision: readVar(styles, '--color-working', '#d49423'),
    cardDocument: readVar(styles, '--color-phone', '#5b3fa8'),
    cardMessage: readVar(styles, '--color-online', '#3f8f6f'),
    fontFamily: readVar(styles, '--font-ui', 'sans-serif'),
    presets,
    personColors,
    forcedColors,
    reducedMotion,
  };
}

export function buildRendererStrings(copy: TranslationNamespaces['canvas']): RendererStrings {
  const r = copy.renderer;
  return {
    defaultFrameTitle: r.defaultFrameTitle,
    emptyNotePlaceholder: r.emptyNotePlaceholder,
    cardNotHeld: r.cardNotHeld,
    cardDeleted: r.cardDeleted,
    agentForOperator: r.agentForOperator,
    cardKinds: {
      task: r.cardKinds.task,
      decision: r.cardKinds.decision,
      document: r.cardKinds.document,
      message: r.cardKinds.message,
    },
    cardStatuses: {
      todo: r.cardStatuses.todo,
      doing: r.cardStatuses.doing,
      done: r.cardStatuses.done,
      blocked: r.cardStatuses.blocked,
      open: r.cardStatuses.open,
      closed: r.cardStatuses.closed,
      withdrawn: r.cardStatuses.withdrawn,
    },
    handIntents: {
      idle: r.handIntents.idle,
      pointing: r.handIntents.pointing,
      drawing: r.handIntents.drawing,
      editing: r.handIntents.editing,
      reading: r.handIntents.reading,
    },
  };
}
