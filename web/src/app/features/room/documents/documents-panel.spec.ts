import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { FakeRoomVfs } from '../../../data-plane/fake-room-vfs';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { DocumentsPanel } from './documents-panel';

const ROOM = '11111111-1111-4111-8111-111111111111';

describe('DocumentsPanel', () => {
  let fixture: ComponentFixture<DocumentsPanel>;
  let el: HTMLElement;

  beforeEach(() => {
    if (typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: (query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        }),
      });
    }
  });

  async function mount(vfs: FakeRoomVfs | null) {
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: { isLocal: false, label: 'browser', events: () => () => undefined } as unknown as DataPlane },
        provideTranslation({ defaultLang: 'en', supportedLangs: ['en'], coreNamespaces: [...BOOT_NAMESPACES], loader: loadCatalog }),
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces(['common', 'room', 'pane']);
    fixture = TestBed.createComponent(DocumentsPanel);
    fixture.componentRef.setInput('roomId', ROOM);
    fixture.componentRef.setInput('vfsOverride', vfs);
    el = fixture.nativeElement as HTMLElement;
    await settle();
  }
  /** Lets the fake's promises and the change detection that follows them finish. */
  async function settle() {
    for (let i = 0; i < 4; i++) {
      await fixture.whenStable();
      await new Promise(resolve => queueMicrotask(() => resolve(undefined)));
    }
  }
  const q = (selector: string) => el.querySelector<HTMLElement>(selector);
  const all = (selector: string) => [...el.querySelectorAll<HTMLElement>(selector)];
  async function click(selector: string, index = 0) {
    const target = all(selector)[index];
    expect(target, selector).toBeTruthy();
    target!.click();
    await settle();
  }
  async function type(selector: string, value: string) {
    const input = q(selector) as HTMLInputElement | HTMLTextAreaElement;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle();
  }
  const text = () => (q('[data-documents-text]') as HTMLTextAreaElement | null)?.value;

  it('says when this data plane runs no documents, and waits for the host to set them up', async () => {
    await mount(null);
    expect(el.textContent).toContain('Shared documents aren’t available in this room yet.');
    TestBed.resetTestingModule();

    const vfs = new FakeRoomVfs(undefined, undefined, { status: 'waiting-epoch', epoch: 0 });
    await mount(vfs);
    expect(el.textContent).toContain('Waiting for the room’s host to set up shared documents.');
    vfs.setState(ROOM, { status: 'ready', epoch: 1 });
    await settle();
    expect(el.textContent).toContain('No documents yet');
  });

  it('creates a document by name, saves it, and lists it with who changed it', async () => {
    const vfs = new FakeRoomVfs();
    await mount(vfs);
    await click('[data-documents-new]');
    await type('[data-documents-name]', 'notes/plan.md');
    q('form')!.dispatchEvent(new Event('submit'));
    await settle();
    expect(el.textContent).toContain('notes/plan.md');
    expect(el.textContent).toContain('New: save to create it');
    expect(await vfs.list(ROOM)).toEqual([]);

    await type('[data-documents-text]', 'First line\n');
    await click('[data-documents-save]');
    expect((await vfs.read(ROOM, 'notes/plan.md')).text).toBe('First line\n');
    expect(el.textContent).toContain('Saved');

    await click('[data-documents-back]');
    const rows = all('[data-documents-row]');
    expect(rows.map(r => r.getAttribute('title'))).toEqual(['notes/plan.md']);
    expect(rows[0]?.textContent).toContain('plan.md');
    await click('[data-documents-row]');
    expect(text()).toBe('First line\n');
  });

  it('shows a peer’s edit at once without a draft, and with one offers their version or saving over it', async () => {
    const vfs = new FakeRoomVfs();
    const { nodeId } = await vfs.write(ROOM, 'a.md', 'one\n');
    await mount(vfs);
    await click('[data-documents-row]');
    expect(text()).toBe('one\n');

    vfs.remoteWrite(ROOM, nodeId, 'two\n');
    await settle();
    expect(text()).toBe('two\n');
    expect(q('[data-documents-theirs]')).toBeNull();

    await type('[data-documents-text]', 'mine\n');
    vfs.remoteWrite(ROOM, nodeId, 'theirs\n');
    await settle();
    expect(el.textContent).toContain('changed this document while you were editing it');
    expect(text()).toBe('mine\n');
    await click('[data-documents-theirs]');
    expect(text()).toBe('theirs\n');
    expect(q('[data-documents-theirs]')).toBeNull();

    await type('[data-documents-text]', 'mine again\n');
    vfs.remoteWrite(ROOM, nodeId, 'theirs again\n');
    await settle();
    // A plain save is refused (the base moved on) and says so; saving over it writes the person's text.
    await click('[data-documents-save]');
    expect((await vfs.read(ROOM, nodeId)).text).toBe('theirs again\n');
    await click('[data-documents-mine]');
    expect((await vfs.read(ROOM, nodeId)).text).toBe('mine again\n');
    expect(q('[data-documents-theirs]')).toBeNull();
  });

  it('lists history, compares an earlier version with now, and restores it as a new commit', async () => {
    const vfs = new FakeRoomVfs();
    const first = await vfs.write(ROOM, 'a.md', 'one\n');
    await vfs.write(ROOM, 'a.md', 'one\ntwo\n', { baseRev: first.rev });
    await mount(vfs);
    await click('[data-documents-row]');
    await click('[data-documents-history]');
    expect(all('[data-documents-entry]')).toHaveLength(2);
    expect(all('[data-documents-entry]')[0]?.textContent).toContain('Current');

    await click('[data-documents-compare]');
    expect(q('[data-documents-diff]')?.textContent).toContain('1 added, 0 removed');
    expect(q('[data-documents-diff]')?.textContent).toContain('+ two');

    await click('[data-documents-restore-version]');
    expect(text()).toBe('one\n');
    expect((await vfs.read(ROOM, 'a.md')).text).toBe('one\n');
    expect(all('[data-documents-entry]')).toHaveLength(3);
    expect(all('[data-documents-entry]')[0]?.textContent).toContain('Restored an earlier version');
  });

  it('deletes a document, lists it among the deleted, and restores it', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'a.md', 'one\n');
    await mount(vfs);
    await click('[data-documents-row]');
    await click('[data-documents-delete]');
    expect(el.textContent).toContain('This document is deleted.');
    expect(q('[data-documents-text]')).toBeNull();

    await click('[data-documents-back]');
    expect(all('[data-documents-row]')).toHaveLength(0);
    q('input[type="checkbox"]')!.click();
    await settle();
    expect(el.textContent).toContain('Deleted');
    await click('.mr-documents__item button[mrButton]');
    expect((await vfs.list(ROOM)).map(d => d.path)).toEqual(['a.md']);
  });

  it('says why a name is refused', async () => {
    const vfs = new FakeRoomVfs();
    await mount(vfs);
    await click('[data-documents-new]');
    await type('[data-documents-name]', '../escape.md');
    q('form')!.dispatchEvent(new Event('submit'));
    await settle();
    await type('[data-documents-text]', 'x');
    await click('[data-documents-save]');
    expect(el.textContent).toContain('Use a name like notes/plan.md');
  });

  it('starts over in another room: the editor closes and the list is that room’s', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'a.md', 'room one\n');
    const OTHER = '22222222-2222-4222-8222-222222222222';
    await vfs.write(OTHER, 'b.md', 'room two\n');
    await mount(vfs);
    await click('[data-documents-row]');
    await type('[data-documents-text]', 'draft in room one\n');
    fixture.componentRef.setInput('roomId', OTHER);
    await settle();
    expect(q('[data-documents-text]')).toBeNull();
    expect(all('[data-documents-row]').map(r => r.textContent)).toEqual([expect.stringContaining('b.md')]);
    expect((await vfs.read(ROOM, 'a.md')).text).toBe('room one\n');
  });

  it('never replaces what the person types while a peer’s change is being read', async () => {
    const vfs = new FakeRoomVfs();
    const { nodeId } = await vfs.write(ROOM, 'a.md', 'one\n');
    await mount(vfs);
    await click('[data-documents-row]');
    // The peer's change starts a read; the person types before it lands.
    vfs.remoteWrite(ROOM, nodeId, 'theirs\n');
    const area = q('[data-documents-text]') as HTMLTextAreaElement;
    area.value = 'typed meanwhile\n';
    area.dispatchEvent(new Event('input'));
    await settle();
    expect(text()).toBe('typed meanwhile\n');
    expect(el.textContent).toContain('changed this document while you were editing it');
    // Their version is one press away; saving over it is the other.
    await click('[data-documents-mine]');
    expect((await vfs.read(ROOM, nodeId)).text).toBe('typed meanwhile\n');
  });

  it('opens a document that exists under another spelling, and never overwrites one created meanwhile', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'notes.md', 'kept\n');
    await mount(vfs);
    await click('[data-documents-new]');
    await type('[data-documents-name]', 'Notes.md');
    q('form')!.dispatchEvent(new Event('submit'));
    await settle();
    expect(text()).toBe('kept\n');
    expect(el.textContent).not.toContain('New: save to create it');

    await click('[data-documents-back]');
    await click('[data-documents-new]');
    await type('[data-documents-name]', 'b.md');
    q('form')!.dispatchEvent(new Event('submit'));
    await settle();
    await type('[data-documents-text]', 'mine\n');
    vfs.remoteWrite(ROOM, 'B.md', 'theirs\n');
    await settle();
    await click('[data-documents-save]');
    expect(el.textContent).toContain('A document with that name already exists.');
    expect((await vfs.read(ROOM, 'b.md')).text).toBe('theirs\n');
  });

  it('asks before leaving a draft, and deletes or restores a version only without one', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'a.md', 'one\n');
    await vfs.write(ROOM, 'a.md', 'two\n');
    await mount(vfs);
    await click('[data-documents-row]');
    await type('[data-documents-text]', 'draft\n');
    expect((q('[data-documents-delete]') as HTMLButtonElement).disabled).toBe(true);
    await click('[data-documents-history]');
    expect((q('[data-documents-restore-version]') as HTMLButtonElement).disabled).toBe(true);

    await click('[data-documents-back]');
    expect(q('[data-documents-leave]')?.textContent).toContain('Leave without saving?');
    expect(text()).toBe('draft\n');
    await click('[data-documents-discard]');
    expect(q('[data-documents-text]')).toBeNull();
    expect(document.activeElement?.getAttribute('data-node')).toBe((await vfs.read(ROOM, 'a.md')).nodeId);
  });

  it('lists only the document’s edits in its history, not its deletes and restores', async () => {
    const vfs = new FakeRoomVfs();
    const first = await vfs.write(ROOM, 'a.md', 'one\n');
    await vfs.remove(ROOM, first.nodeId);
    await vfs.restore(ROOM, first.nodeId);
    await vfs.write(ROOM, 'a.md', 'two\n');
    await mount(vfs);
    await click('[data-documents-row]');
    await click('[data-documents-history]');
    expect(all('[data-documents-entry]')).toHaveLength(2);
    expect((await vfs.history(ROOM, 'a.md'))).toHaveLength(4);
  });

  async function create(path: string) {
    await click('[data-documents-new]');
    await type('[data-documents-name]', path);
    q('form')!.dispatchEvent(new Event('submit'));
    await settle();
  }

  it('writes Markdown with the toolbar and the keyboard, saves on Ctrl+S, and previews it', async () => {
    const vfs = new FakeRoomVfs();
    await mount(vfs);
    await create('notes/plan.md');
    expect(q('[data-documents-modes]')).toBeTruthy();

    await type('[data-documents-text]', 'Plan\nship it');
    const field = q('[data-documents-text]') as HTMLTextAreaElement;
    field.setSelectionRange(5, 12);
    await click('[data-format="bold"]');
    expect(text()).toBe('Plan\n**ship it**');
    field.setSelectionRange(0, 0);
    await click('[data-format="heading"]');
    expect(text()).toBe('# Plan\n**ship it**');

    // Enter carries a checklist on.
    await type('[data-documents-text]', '# Plan\n\n- [x] done');
    field.setSelectionRange(field.value.length, field.value.length);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    expect(text()).toBe('# Plan\n\n- [x] done\n- [ ] ');
    await type('[data-documents-text]', '# Plan\n\n- [x] done\n- [ ] next');

    field.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect((await vfs.read(ROOM, 'notes/plan.md')).text).toBe('# Plan\n\n- [x] done\n- [ ] next');

    const preview = all('[data-documents-modes] button').find(button => button.textContent.trim() === 'Preview');
    preview!.click();
    await settle();
    expect(q('[data-documents-preview] .md-heading[data-level="1"]')?.textContent).toContain('Plan');
    expect(all('[data-documents-preview] .md-check').map(box => box.getAttribute('aria-label'))).toEqual(['Done', 'To do']);
    expect((q('[data-documents-text]') as HTMLTextAreaElement).hidden).toBe(true);
    expect(q('[data-format]')).toBeNull();
  });

  it('keeps plain text plain, and opens a document wide and back with its draft', async () => {
    const vfs = new FakeRoomVfs();
    await mount(vfs);
    await create('notes/todo.txt');
    expect(q('[data-documents-modes]')).toBeNull();
    expect(q('[data-format]')).toBeNull();
    await type('[data-documents-text]', 'draft');

    await click('[data-documents-widen]');
    expect(q('dialog[data-documents-sheet]')).toBeTruthy();
    expect(text()).toBe('draft');
    q('dialog[data-documents-sheet]')!.dispatchEvent(new Event('cancel', { cancelable: true }));
    await settle();
    expect(q('dialog[data-documents-sheet]')).toBeNull();
    expect(text()).toBe('draft');
    expect(el.textContent).toContain('New: save to create it');
  });
});
