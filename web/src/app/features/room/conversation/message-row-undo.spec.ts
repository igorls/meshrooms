import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { BrowserMember } from '@domain/browser/protocol';
import type { CurationUndoScope } from '@domain/browser/topic-curation';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type {
  DecisionRowView,
  MessageRowView,
  TaskLineRowView,
} from '../../../data-plane/protocol.model';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { LayoutState } from '../../../platform/layout-state';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { AgentLine } from './agent-line';
import { DecisionRow } from './decision-row';
import { MessageRow } from './message-row';
import { TaskLineRow } from './task-line';
import { tooltipOf } from '../../../ui/tooltip/tooltip.harness';

const HUMAN_ID = '22222222-2222-4222-8222-222222222222';
const AGENT_ID = '33333333-3333-4333-8333-333333333333';
const MSG_ID = '44444444-4444-4444-8444-444444444444';
const TASK_ID = '66666666-6666-4666-8666-666666666666';
const DEC_ID = '77777777-7777-4777-8777-777777777777';

const MEMBERS: readonly BrowserMember[] = [
  { id: HUMAN_ID, name: 'Alice', role: 'human' },
  { id: AGENT_ID, name: 'Scout', role: 'agent', operatorId: HUMAN_ID },
];

type UndoReq = { readonly scope: CurationUndoScope; readonly key: string };

function makeMessageRow(overrides: Partial<MessageRowView> = {}): MessageRowView {
  return {
    kind: 'message',
    key: `dev-1:${MSG_ID}`,
    id: MSG_ID,
    deviceId: 'dev-1',
    memberId: HUMAN_ID,
    authorName: 'Alice',
    authorKnown: true,
    authorRole: 'human',
    authorAvatar: null,
    operatorId: null,
    operatorName: null,
    runtimeLabel: null,
    at: 1_700_000_000_000,
    text: 'Check auth flow',
    blocks: [{ type: 'paragraph', children: [{ type: 'text', text: 'Check auth flow' }] }],
    segments: [{ kind: 'text', text: 'Check auth flow' }],
    attachments: [],
    replyTo: null,
    reactions: [],
    receipts: { show: false, delivered: 0, total: 0, isLocal: false },
    retracted: false,
    continuation: false,
    forYou: false,
    mine: true,
    ownDevice: true,
    isCanonical: true,
    equivocating: false,
    idCollision: false,
    inStackId: null,
    topicTag: 'auth/oauth',
    topicCurated: {
      scope: 'assign',
      key: `message:${MSG_ID}`,
      by: AGENT_ID,
      byName: 'Scout',
    },
    estimate: 64,
    ...overrides,
  };
}

function makeTaskLineRow(overrides: Partial<TaskLineRowView> = {}): TaskLineRowView {
  return {
    kind: 'task-line',
    key: `task:${TASK_ID}:1`,
    eventId: 'ev-1',
    taskId: TASK_ID,
    title: 'Ship auth',
    status: 'doing',
    changedStatus: 'doing',
    previousStatus: 'todo',
    created: false,
    updated: true,
    renamedFrom: null,
    notesEdited: false,
    removed: false,
    assigneeChanged: false,
    memberId: AGENT_ID,
    actorName: 'Scout',
    actorKnown: true,
    assigneeId: AGENT_ID,
    assigneeName: 'Scout',
    assigneeKnown: true,
    issueChanged: false,
    issue: null,
    taskExists: true,
    at: 1_700_000_001_000,
    topicTag: 'auth/oauth',
    topicCurated: {
      scope: 'assign',
      key: `task:${TASK_ID}`,
      by: AGENT_ID,
      byName: 'Scout',
    },
    estimate: 40,
    ...overrides,
  };
}

function makeDecisionRow(overrides: Partial<DecisionRowView> = {}): DecisionRowView {
  return {
    kind: 'decision',
    key: `decision:${HUMAN_ID}:${DEC_ID}`,
    decisionKey: `${HUMAN_ID}:${DEC_ID}`,
    id: DEC_ID,
    question: 'Use passkeys?',
    context: '',
    mode: 'choice',
    state: 'open',
    options: [
      { id: 'opt-1', label: 'Yes', addedBy: HUMAN_ID },
      { id: 'opt-2', label: 'No', addedBy: HUMAN_ID },
    ],
    askAgents: false,
    closesAt: null,
    createdBy: HUMAN_ID,
    creatorName: 'Alice',
    creatorKnown: true,
    createdAt: 1_700_000_002_000,
    updatedAt: 1_700_000_002_000,
    revision: 1,
    votes: [],
    tally: { result: 'no-votes', optionIds: [], tally: {}, voters: 0, people: 1 },
    settled: false,
    verified: true,
    uncounted: 0,
    viewerVoteOptionId: null,
    canVote: true,
    canManage: true,
    turnedIntoTaskId: null,
    topicTag: 'auth/oauth',
    topicCurated: {
      scope: 'merge',
      key: 'legacy-auth',
      by: AGENT_ID,
      byName: 'Scout',
      previousTag: 'legacy-auth',
    },
    estimate: 140,
    ...overrides,
  };
}

function makeAgentLineRow(overrides: Partial<MessageRowView> = {}): MessageRowView {
  return makeMessageRow({
    key: `dev-agent:${MSG_ID}`,
    deviceId: 'dev-agent',
    memberId: AGENT_ID,
    authorName: 'Scout',
    authorRole: 'agent',
    operatorId: HUMAN_ID,
    operatorName: 'Alice',
    text: 'Indexed auth endpoints',
    blocks: [{ type: 'paragraph', children: [{ type: 'text', text: 'Indexed auth endpoints' }] }],
    segments: [{ kind: 'text', text: 'Indexed auth endpoints' }],
    mine: false,
    ownDevice: false,
    ...overrides,
  });
}

@Component({
  imports: [MessageRow, TaskLineRow, DecisionRow, AgentLine],
  template: `
    <article
      mrMessageRow
      [row]="messageRow()"
      [members]="members"
      [viewerId]="viewerId()"
      [admitted]="admitted()"
      [undoPending]="undoPending()"
      (undoTopic)="undone.push($event)"
    ></article>
    <mr-task-line
      [row]="taskRow()"
      [members]="members"
      [viewerId]="viewerId()"
      [admitted]="admitted()"
      [undoPending]="undoPending()"
      (undoTopic)="undone.push($event)"
    />
    <mr-decision-row
      [row]="decisionRow()"
      [members]="members"
      [viewerId]="viewerId()"
      [admitted]="admitted()"
      [undoPending]="undoPending()"
      (undoTopic)="undone.push($event)"
    />
    <mr-agent-line
      [row]="agentRow()"
      [members]="members"
      [viewerId]="viewerId()"
      [admitted]="admitted()"
      [undoPending]="undoPending()"
      (undoTopic)="undone.push($event)"
    />
  `,
})
class ConversationRowsHost {
  readonly messageRow = signal<MessageRowView>(makeMessageRow());
  readonly taskRow = signal<TaskLineRowView>(makeTaskLineRow());
  readonly decisionRow = signal<DecisionRowView>(makeDecisionRow());
  readonly agentRow = signal<MessageRowView>(makeAgentLineRow());
  readonly members = MEMBERS;
  readonly viewerId = signal<string | undefined>(HUMAN_ID);
  readonly admitted = signal(true);
  readonly undoPending = signal(false);
  readonly undone: UndoReq[] = [];
}

describe('Conversation row 1-click topic Undo (MessageRow, TaskLineRow, DecisionRow, AgentLine)', () => {
  async function setup() {
    const fakePlane = {
      isLocal: false,
      label: 'test',
      events: () => () => undefined,
      setVisibility: () => undefined,
      session: () => Promise.resolve(undefined as never),
    } as unknown as DataPlane;
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
        { provide: DATA_PLANE, useValue: fakePlane },
        { provide: ROOM_ID, useValue: 'room-undo-test' },
        { provide: LayoutState, useValue: { paneBeside: signal(true), coarse: signal(false) } },
        BoardStore,
        DecisionsStore,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'room']);
    const fixture = TestBed.createComponent(ConversationRowsHost);
    await fixture.whenStable();
    return fixture;
  }

  it('shows 1-click Undo across MessageRow, TaskLineRow, DecisionRow, and AgentLine with exact assign/merge scopes', async () => {
    const fixture = await setup();
    const host = fixture.componentInstance;

    const msgBtn = fixture.nativeElement.querySelector('.mr-message__topic-undo') as HTMLButtonElement | null;
    const taskBtn = fixture.nativeElement.querySelector('.mr-task-line__topic-undo') as HTMLButtonElement | null;
    const decBtn = fixture.nativeElement.querySelector('.mr-decision-card__topic-undo') as HTMLButtonElement | null;
    const agentBtn = fixture.nativeElement.querySelector('.mr-agent-line__topic-undo') as HTMLButtonElement | null;

    expect(msgBtn?.textContent?.trim()).toBe('Undo');
    expect(msgBtn?.getAttribute('aria-label')).toContain('Scout');
    expect(taskBtn?.textContent?.trim()).toBe('Undo');
    expect(tooltipOf(decBtn)).toContain('merged');
    expect(agentBtn?.textContent?.trim()).toBe('Undo');

    msgBtn?.click();
    taskBtn?.click();
    decBtn?.click();
    agentBtn?.click();
    await fixture.whenStable();

    expect(host.undone).toEqual([
      { scope: 'assign', key: `message:${MSG_ID}` },
      { scope: 'assign', key: `task:${TASK_ID}` },
      { scope: 'merge', key: 'legacy-auth' },
      { scope: 'assign', key: `message:${MSG_ID}` },
    ]);
  });

  it('renders Undo on grouped continuation messages and blocks duplicate clicks while pending', async () => {
    const fixture = await setup();
    const host = fixture.componentInstance;

    host.messageRow.set(
      makeMessageRow({
        continuation: true,
        topicCurated: {
          scope: 'merge',
          key: 'legacy-auth',
          by: AGENT_ID,
          byName: 'Scout',
          previousTag: 'legacy-auth',
        },
      })
    );
    await fixture.whenStable();

    const contBtn = fixture.nativeElement.querySelector('.mr-message__topic-undo') as HTMLButtonElement | null;
    expect(contBtn).not.toBeNull();
    contBtn?.click();
    await fixture.whenStable();
    expect(host.undone).toEqual([{ scope: 'merge', key: 'legacy-auth' }]);

    host.undoPending.set(true);
    await fixture.whenStable();
    expect(contBtn?.disabled).toBe(true);
    contBtn?.click();
    await fixture.whenStable();
    expect(host.undone).toHaveLength(1);
  });

  it('hides Undo for agent viewers, unadmitted viewers, and uncurated rows', async () => {
    const fixture = await setup();
    const host = fixture.componentInstance;

    host.viewerId.set(AGENT_ID);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelectorAll('[class$="__topic-undo"]').length).toBe(0);

    host.viewerId.set(HUMAN_ID);
    host.admitted.set(false);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelectorAll('[class$="__topic-undo"]').length).toBe(0);

    host.admitted.set(true);
    host.messageRow.set(makeMessageRow({ topicCurated: undefined }));
    host.taskRow.set(makeTaskLineRow({ topicCurated: undefined }));
    host.decisionRow.set(makeDecisionRow({ topicCurated: undefined }));
    host.agentRow.set(makeAgentLineRow({ topicCurated: undefined }));
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelectorAll('[class$="__topic-undo"]').length).toBe(0);
  });
});
