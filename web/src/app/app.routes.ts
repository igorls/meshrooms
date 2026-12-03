import { inject } from '@angular/core';
import { type CanMatchFn, type Routes } from '@angular/router';
import { TranslationService } from '@angular-translation-service/core';
import { ENTRY_CONTEXT } from './boot/entry-context';
import { leaveRoomGuard } from './boot/leave-room-guard';

const ROOM_UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export const localPage: CanMatchFn = () =>
  inject(ENTRY_CONTEXT, { optional: true })?.isLocal === true;

/** The hosted site, as opposed to the desktop app's own page. */
export const hostedPage: CanMatchFn = () =>
  inject(ENTRY_CONTEXT, { optional: true })?.isLocal !== true;

export const validRoomId: CanMatchFn = (_route, segments) =>
  ROOM_UUID_RE.test(segments[1]?.path ?? '');

export const frozenNodePage: CanMatchFn = (_route, segments) => {
  const entry = inject(ENTRY_CONTEXT, { optional: true });
  if (entry?.isLocal) return false;
  const path = segments.map(s => s.path).join('/');
  return path === '' || path === 'prototype/room';
};

export const routes: Routes = [
  {
    path: '',
    pathMatch: 'full',
    canMatch: [frozenNodePage],
    loadComponent: () => import('./boot/retired').then(m => m.Retired),
  },
  // Redirects run before guards, so a redirect never carries canMatch: the hosted root is matched just above.
  { path: '', pathMatch: 'full', redirectTo: 'rooms' },
  {
    path: 'rooms',
    loadComponent: () => import('./features/rooms-home/home').then(m => m.RoomsHome),
  },
  {
    path: 'r/:id',
    resolve: {
      i18n: () => inject(TranslationService).ensureNamespaces(['room', 'mesh']),
    },
    loadComponent: () => import('./features/room/room').then(m => m.RoomPage),
    canMatch: [validRoomId],
    canDeactivate: [leaveRoomGuard],
  },
  // The desktop app's page has no machines to control: its entry there is the agent apps on this computer.
  {
    path: 'agent-apps',
    canMatch: [localPage],
    resolve: {
      i18n: () => inject(TranslationService).ensureNamespaces(['devices']),
    },
    loadComponent: () => import('./features/agent-apps/agent-apps-page').then(m => m.AgentAppsPage),
  },
  {
    path: 'devices',
    canMatch: [hostedPage],
    resolve: {
      i18n: () => inject(TranslationService).ensureNamespaces(['devices']),
    },
    loadComponent: () => import('./features/devices/devices-page').then(m => m.DevicesPage),
  },
  // Only the desktop app's page gets here: hosted /devices matched just above.
  { path: 'devices', redirectTo: 'agent-apps' },
  {
    path: '**',
    canMatch: [frozenNodePage],
    loadComponent: () => import('./boot/retired').then(m => m.Retired),
  },
  {
    path: '**',
    loadComponent: () => import('./boot/not-found').then(m => m.NotFound),
  },
];
