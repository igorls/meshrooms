import { TestBed } from '@angular/core/testing';
import type { ActivatedRouteSnapshot, RouterStateSnapshot } from '@angular/router';
import { provideTranslation } from '@angular-translation-service/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DialogService, type ConfirmDialogOptions } from '../ui/dialog/dialog';
import { leaveRoomGuard, type LeaveRoomCheck } from './leave-room-guard';

const ASK: ConfirmDialogOptions = {
  title: 'Leave the room?',
  message: 'Your draft is not sent.',
  confirmLabel: 'Leave',
  cancelLabel: 'Stay',
  tone: 'danger',
};

function leave(component: LeaveRoomCheck | null) {
  return TestBed.runInInjectionContext(() =>
    leaveRoomGuard(
      component,
      {} as unknown as ActivatedRouteSnapshot,
      {} as unknown as RouterStateSnapshot,
      {} as unknown as RouterStateSnapshot
    )
  );
}

describe('leaveRoomGuard', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: ['common'],
          loader: async () => ({}),
          detectLanguage: false,
        }),
      ],
    });
  });
  // The spies are on DialogService itself, which later spec files in this worker use.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lets a room with nothing unsaved go without asking', async () => {
    const confirm = vi.spyOn(DialogService.prototype, 'confirm');
    expect(await leave({ hasUnsavedRoomWork: () => false })).toBe(true);
    expect(await leave(null)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('asks before leaving unsaved work, and stays or leaves on the answer', async () => {
    const confirm = vi.spyOn(DialogService.prototype, 'confirm').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const room: LeaveRoomCheck = { hasUnsavedRoomWork: () => true, leaveConfirmOptions: () => ASK };
    expect(await leave(room)).toBe(false);
    expect(await leave(room)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenLastCalledWith(ASK);
  });
});
