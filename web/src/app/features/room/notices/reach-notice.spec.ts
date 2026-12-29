import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { IDLE_STALE_MS, WORKING_STALE_MS, type AgentActivity } from '@domain/browser/activity';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { Clock } from '../../../platform/clock';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { REACH_GRACE_MS, ReachNotice } from './reach-notice';

const ROOM = 'room-1';
const MEMBERS = [
  { id: 'a-1', name: 'Reviewer', role: 'agent' as const, operatorId: 'm-1' },
  { id: 'a-2', name: 'Test runner', role: 'agent' as const, operatorId: 'm-1' },
  { id: 'a-3', name: 'Theirs', role: 'agent' as const, operatorId: 'm-2' },
];
const MINUTE = 60_000;

describe('ReachNotice', () => {
  let now: number;
  let tick: ReturnType<typeof signal<number>>;
  let fixture: ComponentFixture<ReachNotice>;
  let root: HTMLElement;

  const listening = (): AgentActivity => ({ state: 'idle', since: now - 5 * MINUTE });
  const notListening = (quiet: number): AgentActivity => ({ state: 'idle', since: now - 60 * MINUTE, quiet });
  const title = () => root.querySelector('.mr-reach-notice__title')?.textContent?.trim() ?? null;
  const body = () => root.querySelector('.mr-reach-notice__body')?.textContent?.trim() ?? null;
  const button = (label: string) =>
    Array.from(root.querySelectorAll('button')).find(b => b.textContent?.trim() === label) as HTMLButtonElement;

  async function show(activities: Record<string, AgentActivity>, inputs: Record<string, unknown> = {}): Promise<void> {
    fixture.componentRef.setInput('activities', new Map(Object.entries(activities)));
    fixture.componentRef.setInput('now', now);
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    await fixture.whenStable();
  }

  beforeEach(async () => {
    now = Date.now();
    tick = signal(now);
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: Clock, useValue: { halfMinute: tick, minute: tick } },
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room']);
    const prefs = TestBed.inject(PrefsStore);
    for (const member of MEMBERS) prefs.writeLocalPref(`reach-notice-dismissed:${ROOM}:${member.id}`, null);

    fixture = TestBed.createComponent(ReachNotice);
    fixture.componentRef.setInput('roomId', ROOM);
    fixture.componentRef.setInput('agents', MEMBERS);
    fixture.componentRef.setInput('selfId', 'm-1');
    fixture.componentRef.setInput('connected', true);
    root = fixture.nativeElement as HTMLElement;
  });

  it('tells an operator, and nobody else, that their agent stopped listening', async () => {
    await show({ 'a-1': notListening(12 * MINUTE), 'a-2': listening(), 'a-3': notListening(40 * MINUTE) });
    expect(title()).toBe('Your agent Reviewer can’t be reached');
    expect(body()).toContain('Its session stopped listening 12 minutes ago.');

    // The agent of someone else in the room is theirs to hear about.
    await show({ 'a-1': listening(), 'a-2': listening(), 'a-3': notListening(40 * MINUTE) });
    expect(root.textContent?.trim()).toBe('');
    await show({ 'a-1': notListening(12 * MINUTE) }, { selfId: 'm-3' });
    expect(root.textContent?.trim()).toBe('');
  });

  it('says when an agent went quiet in the middle of work, in the unit a person would use', async () => {
    await show({ 'a-1': { state: 'working', since: now - 3 * 60 * MINUTE, on: {}, quiet: WORKING_STALE_MS + 90 * MINUTE } });
    expect(body()).toContain('It was working when it last checked in, 2 hours ago');
    // A working agent that checked in recently is working, not gone.
    await show({ 'a-1': { state: 'working', since: now - 3 * 60 * MINUTE, on: {} } });
    expect(root.textContent?.trim()).toBe('');
  });

  it('waits before calling an agent offline, and says nothing while this device is itself cut off', async () => {
    await show({ 'a-1': { state: 'offline' }, 'a-2': listening() });
    // Just seen offline: it may only be reconnecting.
    expect(root.textContent?.trim()).toBe('');
    tick.set(Date.now() + REACH_GRACE_MS + 1000);
    await fixture.whenStable();
    expect(title()).toBe('Your agent Reviewer can’t be reached');
    expect(body()).toContain('It isn’t connected to this room');

    // Without the room service every agent looks offline; that says nothing about them.
    await show({ 'a-1': { state: 'offline' }, 'a-2': { state: 'offline' } }, { connected: false });
    expect(root.textContent?.trim()).toBe('');
  });

  it('names every agent that is gone, and opens the first in the members list', async () => {
    const reviewed: string[] = [];
    fixture.componentInstance.review.subscribe(id => reviewed.push(id));
    await show({ 'a-1': notListening(IDLE_STALE_MS + MINUTE), 'a-2': notListening(2 * 60 * MINUTE) });
    expect(title()).toBe('Your agents Reviewer and Test runner can’t be reached');
    expect(body()).toContain('Messages for them wait');
    button('Show in Room settings').click();
    expect(reviewed).toEqual(['a-1']);
  });

  it('stays dismissed through the same absence, and comes back for the next one', async () => {
    const prefs = TestBed.inject(PrefsStore);
    await show({ 'a-1': notListening(12 * MINUTE) });
    button('Not now').click();
    await fixture.whenStable();
    expect(root.textContent?.trim()).toBe('');
    expect(typeof prefs.readLocalPref(`reach-notice-dismissed:${ROOM}:a-1`)).toBe('number');

    // Later, still the same absence: its last check-in is from before the dismissal.
    now += 20 * MINUTE;
    await show({ 'a-1': notListening(32 * MINUTE) });
    expect(root.textContent?.trim()).toBe('');

    // It came back, which forgets the dismissal, and then stopped listening again.
    await show({ 'a-1': listening() });
    expect(prefs.readLocalPref(`reach-notice-dismissed:${ROOM}:a-1`)).toBeUndefined();
    now += 10 * MINUTE;
    await show({ 'a-1': notListening(4 * MINUTE) });
    expect(title()).toBe('Your agent Reviewer can’t be reached');
  });

  it('comes back after a dismissal when the agent wrote since, even if no page saw it return', async () => {
    const prefs = TestBed.inject(PrefsStore);
    prefs.writeLocalPref(`reach-notice-dismissed:${ROOM}:a-1`, now - 60 * MINUTE);
    fixture.destroy();
    fixture = TestBed.createComponent(ReachNotice);
    for (const [name, value] of Object.entries({ roomId: ROOM, agents: MEMBERS, selfId: 'm-1', connected: true })) {
      fixture.componentRef.setInput(name, value);
    }
    root = fixture.nativeElement as HTMLElement;

    // Dismissed an hour ago, offline since before that: nothing new to say.
    await show({ 'a-1': { state: 'offline' } });
    tick.set(Date.now() + REACH_GRACE_MS + 1000);
    await fixture.whenStable();
    expect(root.textContent?.trim()).toBe('');

    // It wrote in the room half an hour ago, so it was back in between: this is a new absence.
    await show({ 'a-1': { state: 'offline' } }, { lastWrote: { 'a-1': now - 30 * MINUTE } });
    expect(title()).toBe('Your agent Reviewer can’t be reached');
  });
});
