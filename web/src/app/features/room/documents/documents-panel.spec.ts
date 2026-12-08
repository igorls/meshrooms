import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { FakeRoomVfs } from '../../../data-plane/fake-room-vfs';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { DocumentsPanel } from './documents-panel';

const ROOM = '11111111-1111-4111-8111-111111111111';

describe('DocumentsPanel', () => {
  let fixture: ComponentFixture<DocumentsPanel>;
  let el: HTMLElement;

  async function mount(vfs: FakeRoomVfs | null, options: { roomStore?: boolean } = {}) {
    TestBed.configureTestingModule({
      providers: [
        { provide: DATA_PLANE, useValue: { isLocal: false, label: 'browser', events: () => () => undefined, setVisibility: () => undefined } as unknown as DataPlane },
        ...(options.roomStore ? [{ provide: ROOM_ID, useValue: ROOM }, RoomStore] : []),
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
  async function setMode(label: 'View' | 'Edit' | 'Split') {
    const button = all('[data-documents-modes] button').find(b => b.textContent.trim() === label);
    expect(button, `mode button ${label}`).toBeTruthy();
    button!.click();
    await settle();
  }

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

  it('tells a device the host has not confirmed yet why its documents wait, and reads the state again once confirmed', async () => {
    const vfs = new FakeRoomVfs(undefined, undefined, { status: 'waiting-roster', epoch: 0 });
    await mount(vfs, { roomStore: true });
    const roomStore = TestBed.inject(RoomStore);
    roomStore.applyStatus(1, { trust: { unconfirmed: [], waiting: true } });
    await settle();
    expect(q('[data-documents-waiting-roster]')?.textContent?.trim()).toBe(
      'Waiting for the room host to confirm this device. Documents open once the host’s device is online.'
    );
    expect(el.textContent).not.toContain('set up shared documents');

    // The engine's state moves with no document event; the room status saying the device is confirmed reads it again.
    const state = vfs.state.bind(vfs);
    let shown: ReturnType<typeof state> = { status: 'waiting-roster', epoch: 0 };
    vfs.state = () => shown;
    shown = { status: 'waiting-epoch', epoch: 0 };
    roomStore.applyStatus(2, { trust: { unconfirmed: [], waiting: false } });
    await settle();
    expect(q('[data-documents-waiting-roster]')).toBeNull();
    expect(el.textContent).toContain('Waiting for the room’s host to set up shared documents.');
    vfs.state = state;
  });

  it('says the documents are not shared with this device yet, asks nothing of them, and lists them once shared', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'notes.md', 'hello');
    let lists = 0;
    const list = vfs.list.bind(vfs);
    vfs.list = (...args: Parameters<typeof list>) => { lists++; return list(...args); };
    await mount(null, { roomStore: true });
    const roomStore = TestBed.inject(RoomStore);
    roomStore.applyStatus(1, { trust: { unconfirmed: [], waiting: false, noWorkspace: true } });
    fixture.componentRef.setInput('vfsOverride', vfs);
    await settle();
    expect(q('[data-workspace-not-shared]')?.textContent).toContain('Not shared with you yet');
    expect(el.querySelector('[role="progressbar"], .mr-spinner')).toBeNull();
    expect(q('[data-documents-new]')).toBeNull();
    expect(lists).toBe(0);
    // The host shares them: the next status no longer says so, and the documents are listed.
    roomStore.applyStatus(2, { trust: { unconfirmed: [], waiting: false } });
    await settle();
    expect(q('[data-workspace-not-shared]')).toBeNull();
    expect(lists).toBeGreaterThan(0);
    expect(el.textContent).toContain('notes');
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
    // Existing documents open in View mode by default.
    expect((q('[data-documents-text]') as HTMLTextAreaElement).hidden).toBe(true);
    expect(q('[data-documents-preview]')?.textContent).toContain('First line');
    expect(text()).toBe('First line\n');
  });

  it('shows a peer’s edit at once without a draft, and with one offers their version or saving over it', async () => {
    const vfs = new FakeRoomVfs();
    const { nodeId } = await vfs.write(ROOM, 'a.md', 'one\n');
    await mount(vfs);
    await click('[data-documents-row]');
    expect(q('[data-documents-preview]')?.textContent).toContain('one');

    vfs.remoteWrite(ROOM, nodeId, 'two\n');
    await settle();
    expect(q('[data-documents-preview]')?.textContent).toContain('two');
    expect(q('[data-documents-theirs]')).toBeNull();

    await setMode('Edit');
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

    await setMode('View');
    expect(q('[data-documents-preview] .md-heading[data-level="1"]')?.textContent).toContain('Plan');
    expect(all('[data-documents-preview] .md-check').map(box => box.getAttribute('aria-label'))).toEqual(['Done', 'To do']);
    expect((q('[data-documents-text]') as HTMLTextAreaElement).hidden).toBe(true);
    expect(q('[data-format]')).toBeNull();
  });

  it('gives an SVG one Preview · Source · Edit switch that keeps Source across Edit, and one Copy for the document', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle r="4"/></svg>';
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'art/dot.svg', svg);
    await mount(vfs);
    await click('[data-documents-row]');

    expect(all('[data-documents-modes] button').map(b => b.textContent.trim())).toEqual(['Preview', 'Source', 'Edit']);
    expect(q('[data-viewer-svg-mode]')).toBeNull();
    expect(q('[data-viewer-svg-img]')).toBeTruthy();
    // Copy sits once, in the sheet's own row, not again in a bar under it.
    expect(all('[data-documents-copy]')).toHaveLength(1);
    expect(q('[data-viewer-copy]')).toBeNull();

    // Edit, then straight to Source: the viewer is drawn again and must not fall back to Preview.
    const pick = async (label: string) => {
      all('[data-documents-modes] button').find(b => b.textContent.trim() === label)!.click();
      await settle();
    };
    await pick('Edit');
    expect((q('[data-documents-text]') as HTMLTextAreaElement).hidden).toBe(false);
    await pick('Source');
    expect(q('[data-viewer-svg-img]')).toBeNull();
    expect(q('[data-viewer-code]')?.textContent).toContain('<circle r="4"/>');
    // The format and line count live in the footer only, and Wrap lines joins Copy in the sheet's row.
    expect(q('[data-documents-preview] .mr-doc-viewer__badge')).toBeNull();
    expect(q('[data-viewer-wrap]')).toBeNull();
    await click('[data-documents-wrap]');
    expect(q('[data-documents-wrap]')?.getAttribute('aria-pressed')).toBe('true');
    expect(q('[data-viewer-code]')?.classList.contains('is-wrapped')).toBe(true);
    await pick('Preview');
    expect(q('[data-documents-wrap]')).toBeNull();
  });

  it('lines numeric table columns up on the right and leaves text columns at the start', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'data/runs.csv', 'run,feature,minutes\n98,spread,9.34\n109,spread,36.89\n101,fuel,\n');
    await mount(vfs);
    await click('[data-documents-row]');
    const heads = all('[data-documents-preview] thead th');
    expect(heads.map(h => h.classList.contains('is-num'))).toEqual([true, false, true]);
    const firstRow = all('[data-documents-preview] tbody tr:first-child td');
    expect(firstRow.map(c => c.classList.contains('is-num'))).toEqual([true, false, true]);
  });

  it('supports View/Edit for plain text, and opens a document wide and back with its draft', async () => {
    const vfs = new FakeRoomVfs();
    await mount(vfs);
    await create('notes/todo.txt');
    // New empty document auto-opens in Edit mode with the View/Edit toggle available.
    expect(q('[data-documents-modes]')).toBeTruthy();
    expect((q('[data-documents-text]') as HTMLTextAreaElement).hidden).toBe(false);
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

  it('defaults extensionless new files to .md, preserves arbitrary extensions, and shows format badges', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'metrics.json', '{"ok":true}');
    await vfs.write(ROOM, 'data.csv', 'a,b\n1,2\n');
    await vfs.write(ROOM, 'dashboard.html', '<h1>Hi</h1>');
    await mount(vfs);

    const tiles = all('.mr-documents__tile');
    expect(tiles.map(t => t.getAttribute('data-tone'))).toContain('data');
    expect(tiles.map(t => t.getAttribute('data-tone'))).toContain('web');

    await create('notes/meeting');
    expect(el.textContent).toContain('notes/meeting.md');
    expect((q('[data-documents-text]') as HTMLTextAreaElement).hidden).toBe(false);
  });

  it('opens an existing extensionless document when its exact name is typed, and moves focus into the editor', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'notes/standup', 'agent notes\n');
    await mount(vfs);

    await create('notes/standup');
    expect(el.textContent).not.toContain('New: save to create it');
    expect(q('[data-documents-preview]')?.textContent).toContain('agent notes');
    const editor = q('mr-document-editor');
    expect(editor).toBeTruthy();
    expect(editor!.contains(document.activeElement)).toBe(true);
    // Only one focusable "Preview of ..." region (no duplicate nested inner region).
    const regions = all('[role="region"][tabindex="0"]').filter(
      r => r.getAttribute('aria-label') === 'Preview of notes/standup'
    );
    expect(regions).toHaveLength(1);
  });

  it('preserves unsaved drafts and renders live draft preview when toggling Edit to View and back', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'notes.md', '# Original\n');
    await mount(vfs);

    await click('[data-documents-row]');
    expect((q('[data-documents-text]') as HTMLTextAreaElement).hidden).toBe(true);
    expect(q('[data-documents-preview] .md-heading[data-level="1"]')?.textContent).toContain('Original');

    await setMode('Edit');
    await type('[data-documents-text]', '# Updated Draft\n');
    expect(el.textContent).toContain('Unsaved changes');

    // Switch Edit -> View: draft is preserved and rendered live, dirty state & Save remain active.
    await setMode('View');
    expect(q('[data-documents-preview] .md-heading[data-level="1"]')?.textContent).toContain('Updated Draft');
    expect(el.textContent).toContain('Unsaved changes');
    expect((q('[data-documents-save]') as HTMLButtonElement).disabled).toBe(false);

    // Leaving while dirty in View mode still prompts to confirm discarding.
    await click('[data-documents-back]');
    expect(q('[data-documents-leave]')?.textContent).toContain('Leave without saving?');
    await click('[data-documents-leave] button');

    // Switching View -> Edit returns the exact unsaved draft.
    await setMode('Edit');
    expect(text()).toBe('# Updated Draft\n');
  });

  async function setListView(label: 'Folders' | 'Recent') {
    const button = all('[data-documents-view-mode] button').find(b => b.textContent.trim() === label);
    expect(button, `list view button ${label}`).toBeTruthy();
    button!.click();
    await settle();
  }

  it('defaults to Recent for root-only rooms and Folders for nested rooms, with Folders/Recent toggle', async () => {
    const rootVfs = new FakeRoomVfs();
    await rootVfs.write(ROOM, 'alpha.md', 'a');
    await rootVfs.write(ROOM, 'beta.md', 'b');
    await mount(rootVfs);

    expect(q('[data-documents-recent]')).toBeTruthy();
    expect(q('[data-documents-tree]')).toBeNull();
    TestBed.resetTestingModule();

    const nestedVfs = new FakeRoomVfs();
    await nestedVfs.write(ROOM, 'plans/roadmap.md', 'p');
    await nestedVfs.write(ROOM, 'demos/live-dashboard/index.html', '<h1>Hi</h1>');
    await nestedVfs.write(ROOM, 'README.md', 'root');
    await mount(nestedVfs);

    expect(q('[data-documents-tree]')).toBeTruthy();
    expect(all('[data-documents-folder]').map(f => f.getAttribute('data-folder'))).toEqual([
      'demos/live-dashboard',
      'plans',
    ]);
    // Zero nested interactive controls inside folder buttons.
    for (const folderBtn of all('[data-documents-folder]')) {
      expect(folderBtn.querySelector('button, a, input')).toBeNull();
    }

    await setListView('Recent');
    expect(q('[data-documents-recent]')).toBeTruthy();
    expect(q('[data-documents-tree]')).toBeNull();
    expect(all('[data-documents-row]')).toHaveLength(3);

    await setListView('Folders');
    expect(q('[data-documents-tree]')).toBeTruthy();
  });

  it('auto-collapses folders when > 12 documents exist, expands/collapses on click, and keeps ancestor expanded on back', async () => {
    const vfs = new FakeRoomVfs();
    for (let i = 1; i <= 6; i++) {
      await vfs.write(ROOM, `demos/live-dashboard/file-${String(i)}.html`, `<h1>${String(i)}</h1>`);
    }
    for (let i = 1; i <= 5; i++) {
      await vfs.write(ROOM, `plans/plan-${String(i)}.md`, `# Plan ${String(i)}`);
    }
    for (let i = 1; i <= 4; i++) {
      await vfs.write(ROOM, `reviews/pr294/round2/probes/probe-${String(i)}.md`, `probe ${String(i)}`);
    }
    await mount(vfs);

    // 15 documents (> 12): starts collapsed so top-level folders are immediately scannable.
    const folders = all('[data-documents-folder]');
    expect(folders.map(f => f.getAttribute('data-folder'))).toEqual([
      'demos/live-dashboard',
      'plans',
      'reviews/pr294/round2/probes',
    ]);
    expect(folders.every(f => f.getAttribute('aria-expanded') === 'false')).toBe(true);
    expect(all('[data-documents-row]')).toHaveLength(0);
    expect(folders[0]?.textContent).toContain('6');
    expect(folders[2]?.textContent).toContain('4');

    // Expand demos/live-dashboard and open a file inside it.
    await click('[data-documents-folder][data-folder="demos/live-dashboard"]');
    expect(q('[data-documents-folder][data-folder="demos/live-dashboard"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(all('[data-documents-row]')).toHaveLength(6);

    const targetRow = all('[data-documents-row]').find(r => r.getAttribute('title') === 'demos/live-dashboard/file-1.html');
    expect(targetRow).toBeTruthy();
    targetRow!.click();
    await settle();

    // Returning from the editor keeps demos/live-dashboard expanded and restores focus.
    await click('[data-documents-back]');
    expect(q('[data-documents-folder][data-folder="demos/live-dashboard"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement?.getAttribute('title')).toBe('demos/live-dashboard/file-1.html');

    // Collapse it again.
    await click('[data-documents-folder][data-folder="demos/live-dashboard"]');
    expect(q('[data-documents-folder][data-folder="demos/live-dashboard"]')?.getAttribute('aria-expanded')).toBe('false');
    expect(all('[data-documents-row]')).toHaveLength(0);
  });

  it('filters across collapsed folders in real time, highlights matches, supports Escape/clear, and shows honest empty state', async () => {
    const vfs = new FakeRoomVfs();
    for (let i = 1; i <= 14; i++) {
      await vfs.write(ROOM, `plans/item-${String(i)}.md`, `plan ${String(i)}`);
    }
    await vfs.write(ROOM, 'demos/live-dashboard/index.html', '<h1>Live</h1>');
    await mount(vfs);

    // Folders start collapsed (> 12 files), yet search finds the file inside collapsed folder.
    expect(all('[data-documents-row]')).toHaveLength(0);

    await type('[data-documents-search]', 'dashboard');
    expect(q('[data-documents-search-results]')).toBeTruthy();
    const matches = all('[data-documents-row]');
    expect(matches.map(r => r.getAttribute('title'))).toEqual(['demos/live-dashboard/index.html']);
    expect(matches[0]?.querySelector('mark')?.textContent?.toLowerCase()).toBe('dashboard');

    // Honest empty state when nothing matches.
    await type('[data-documents-search]', 'nonexistent-xyz');
    expect(q('[data-documents-search-empty]')?.textContent).toContain('No documents match “nonexistent-xyz”');

    // Escape clears search and stops propagation so the side panel stays open.
    const searchInput = q('[data-documents-search]') as HTMLInputElement;
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    let bubbled = false;
    el.addEventListener('keydown', () => { bubbled = true; }, { once: true });
    searchInput.dispatchEvent(esc);
    await settle();
    expect(bubbled).toBe(false);
    expect(searchInput.value).toBe('');
    expect(q('[data-documents-tree]')).toBeTruthy();

    // Clear button also clears search.
    await type('[data-documents-search]', 'index');
    expect(q('[data-documents-search-clear]')).toBeTruthy();
    await click('[data-documents-search-clear]');
    expect((q('[data-documents-search]') as HTMLInputElement).value).toBe('');
  });

  it('supports clickable folder breadcrumbs, prefills New document with focused folder, and caps deep indent', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'demos/live-dashboard/index.html', '<h1>Dashboard</h1>');
    await vfs.write(ROOM, 'demos/other/app.html', '<h1>Other</h1>');
    await vfs.write(ROOM, 'a/f0.md', '0');
    await vfs.write(ROOM, 'a/b/f1.md', '1');
    await vfs.write(ROOM, 'a/b/c/f2.md', '2');
    await vfs.write(ROOM, 'a/b/c/d/f3.md', '3');
    await vfs.write(ROOM, 'a/b/c/d/e/f4.md', '4');
    await vfs.write(ROOM, 'a/b/c/d/e/f/f5.md', '5');
    await mount(vfs);

    // Visual depth is capped at 4 even for 6-level nesting.
    const deepest = all('.mr-documents__item').find(li =>
      li.querySelector('[data-documents-row]')?.getAttribute('title') === 'a/b/c/d/e/f/f5.md'
    );
    expect(deepest?.getAttribute('data-visual-depth')).toBe('4');

    // Focus into demos/live-dashboard via sibling focus button.
    await click('[data-documents-focus-folder][data-folder="demos/live-dashboard"]');
    expect(q('[data-documents-breadcrumbs]')?.textContent).toContain('All documents');
    expect(q('[data-documents-breadcrumbs]')?.textContent).toContain('demos');
    expect(q('[data-documents-breadcrumbs]')?.textContent).toContain('live-dashboard');
    expect(all('[data-documents-row]').map(r => r.getAttribute('title'))).toEqual(['demos/live-dashboard/index.html']);

    // Clicking + New document while focused in a folder prefills the folder prefix and disables Create until a filename is typed.
    await click('[data-documents-new]');
    expect((q('[data-documents-name]') as HTMLInputElement).value).toBe('demos/live-dashboard/');
    const createBtn = q('form.mr-documents__new button[type="submit"]') as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
    q('form.mr-documents__new')!.dispatchEvent(new Event('submit'));
    await settle();
    expect(q('mr-document-editor')).toBeNull();
    await click('.mr-documents__actions button[variant="text"], .mr-documents__actions button:nth-child(2)');

    // Clicking ancestor crumb `demos` scopes up to `demos` and keeps focus inside the panel (never <body>).
    await click('[data-documents-crumb="demos"]');
    expect(document.activeElement).not.toBe(document.body);
    expect(el.contains(document.activeElement)).toBe(true);
    expect(all('[data-documents-folder]').map(f => f.getAttribute('data-folder'))).toEqual([
      'demos/live-dashboard',
      'demos/other',
    ]);

    // Clicking `All documents` returns to root, hides breadcrumb bar, and restores focus to the folder row.
    await click('[data-documents-crumb=""]');
    expect(q('[data-documents-breadcrumbs]')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(el.contains(document.activeElement)).toBe(true);
  });

  it('exposes nested folder lists with aria-controls, sr-only folder context on tree rows, and cross-boundary search marks', async () => {
    const vfs = new FakeRoomVfs();
    await vfs.write(ROOM, 'notes/plan.md', '# Plan');
    await vfs.write(ROOM, 'plans/q1/a.md', '# A');
    await mount(vfs);

    // Nested <ul> inside expanded folder <li> wired by aria-controls.
    const notesFolder = q('[data-documents-folder][data-folder="notes"]')!;
    const groupId = notesFolder.getAttribute('aria-controls');
    expect(groupId).toBeTruthy();
    const sublist = el.querySelector(`ul#${groupId!}`);
    expect(sublist).toBeTruthy();
    expect(sublist!.querySelector('[data-documents-row][title="notes/plan.md"]')).toBeTruthy();

    // Tree document row retains folder text (visually hidden) for screen readers and e2e row locators.
    const planRow = q('[data-documents-row][title="notes/plan.md"]')!;
    expect(planRow.textContent).toContain('plan.md');
    expect(planRow.textContent).toContain('notes/');
    expect(planRow.querySelector('.sr-only')?.textContent).toBe('notes/');

    // Cross-boundary search highlights both folder suffix and filename prefix.
    await type('[data-documents-search]', 'es/pl');
    const marks = all('[data-documents-search-results] mark').map(m => m.textContent);
    expect(marks).toEqual(['pl', 'es/']);
  });
});
