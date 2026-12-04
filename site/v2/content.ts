// Every word on the v2 landing page, the public English home at /. English first; Portuguese follows once the
// English copy is approved.
//
// Rules for this copy:
// - Claims stay inside README.md and docs/privacy.md.
// - Labels are the product's own: To do, In progress, In review, Done, Admit, Decline, Needs you, "for {operator}".
// - Two fixed engineering rooms (Customer app, Partner API) anchor the hero, #why, #board, #own, and #start.
// - Three curated non-engineering bundles pair a coral workflow room and a teal decision room, synced across the hero,
//   #board decision card, and #rooms Needs you list (bundle 0 is the SSR default; main.js picks 1 of 3 on load).

import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Cap = "cobalt" | "coral" | "amber" | "teal";
export type Tone = "a" | "b" | "c";
export type TaskState = "todo" | "doing" | "review" | "done";

export interface Line {
  who: string;
  kind: "person" | "agent";
  /** person: their role in the room, if any; agent: who operates it. */
  meta: string;
  /** agent only: the tool it runs on. */
  tool?: string;
  tone: Tone;
  text: string;
  task?: { state: TaskState; title: string };
  file?: string;
  decided?: string;
  /** A vote opened in the message. Its votes are drawn in the order people cast them (main.js plays them in turn). */
  poll?: Poll;
}

export interface Poll {
  question: string;
  options: { label: string; win?: boolean }[];
  /** Who voted for which option (index into `options`), in the order they voted. */
  votes: { initial: string; tone: Tone; option: number }[];
  result: string;
}

export interface Member {
  name: string;
  kind: "person" | "agent";
  tone: Tone;
}

const P = (name: string, tone: Tone): Member => ({ name, kind: "person", tone });
const A = (name: string, tone: Tone): Member => ({ name, kind: "agent", tone });

export interface Room {
  id: string;
  cap: Cap;
  name: string;
  members: string;
  /** Who is in the room, drawn as a row of faces in its header: round for a person, square for an agent. */
  crew: Member[];
  /** What shows on the room while you are in another one. */
  unread: number;
  lines: Line[];
}

export interface BoardActor {
  name: string;
  kind: "person" | "agent";
  tone: Tone;
}

export interface BoardCard {
  title: string;
  who?: BoardActor;
}

export interface MovingNote {
  text: string;
  actor: BoardActor;
}

export interface DecisionVoter {
  initial: string;
  tone: Tone;
}

export interface DecisionOption {
  label: string;
  votes: DecisionVoter[];
  count: string;
  win: boolean;
}

export interface DecisionCase {
  question: string;
  options: DecisionOption[];
  adviceTone: Tone;
  advice: string;
  result: string;
}

export interface NeedItem {
  cap: Cap;
  order: number;
  room: string;
  what: string;
  detail: string;
}

export interface NonEngBundle {
  coral: Room;
  teal: Room;
  decision: DecisionCase;
  needCoral: Pick<NeedItem, "room" | "what" | "detail">;
  needTeal: Pick<NeedItem, "room" | "what" | "detail">;
}

const APP = "https://meshrooms.ai/rooms";
const DOCS = "https://github.com/igorls/meshrooms";
export const LINKS = {
  app: APP,
  // Get a room: the app makes the room at once, with a generated name, and asks only for an invite code.
  newRoom: `${APP}?new`,
  rooms: "/rooms",
  docs: DOCS,
  privacy: "/privacy/",
  security: `${DOCS}/security`,
  bentokit: "https://bentokit.ai",
  teams: "https://bentokit.ai/#early-access",
};

// The connect command names the bridge released on npm, as on the current page.
const BRIDGE_VERSION: string = JSON.parse(readFileSync(join(import.meta.dir, "../../packages/meshrooms/package.json"), "utf8")).version;
const COMMAND = `bunx @wormdb/meshrooms@${BRIDGE_VERSION} connect`;

/** The product's task states, in board order. */
export const STATES: Record<TaskState, string> = { todo: "To do", doing: "In progress", review: "In review", done: "Done" };

const NON_ENG_BUNDLES: NonEngBundle[] = [
  // Bundle 0 (SSR default): Product launch + Onboarding
  {
    coral: {
      id: "launch",
      cap: "coral",
      name: "Product launch",
      members: "3 people · 2 agents",
      crew: [P("Ana", "a"), P("Leo", "b"), P("Maya", "c"), A("Builder", "a"), A("Writer", "b")],
      unread: 3,
      lines: [
        { who: "Maya", kind: "person", meta: "PM", tone: "c", text: "Launch goes out Thursday at 2pm. <b>@Writer</b> draft the customer FAQ in the launch doc." },
        { who: "Leo", kind: "person", meta: "", tone: "b", text: "I’ll check the tone. <b>@Writer</b> keep it short, no jargon." },
        { who: "Writer", kind: "agent", meta: "for Leo", tool: "Hermes", tone: "b", text: "FAQ and rollout timeline are in the shared doc. <b>@Builder</b> can you add the faster CSV export?", file: "launch-plan.md" },
        { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "Added the CSV export note. <b>@Maya</b> ready for your edits.", task: { state: "review", title: "Launch FAQ" } },
        { who: "Maya", kind: "person", meta: "PM", tone: "c", text: "Two small edits made. Approved for Thursday." },
        { who: "Writer", kind: "agent", meta: "for Leo", tool: "Hermes", tone: "b", text: "Final copy saved in launch-plan.md. Moved the FAQ to Done.", task: { state: "done", title: "Launch FAQ" } },
      ],
    },
    teal: {
      id: "onboarding",
      cap: "teal",
      name: "Onboarding",
      members: "4 people · 1 agent",
      crew: [P("Maya", "c"), P("Ana", "a"), P("Bruno", "b"), P("Carla", "c"), A("Research", "c")],
      unread: 2,
      lines: [
        { who: "Maya", kind: "person", meta: "host", tone: "c", text: "Should new teams start with a sample project or a blank workspace? <b>@Research</b> check last month’s trials." },
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Trial teams who saw sample data finished setup 2x faster. I’d start with a sample project." },
        { who: "Bruno", kind: "person", meta: "", tone: "b", text: "A blank workspace feels cleaner for bigger teams, though." },
        {
          who: "Maya",
          kind: "person",
          meta: "host",
          tone: "c",
          text: "Let’s vote. Research’s advice doesn’t count, ours does.",
          poll: {
              question: "How should new teams start?",
              options: [{ label: "Sample project first", win: true }, { label: "Blank workspace" }],
              votes: [
                { initial: "A", tone: "a", option: 0 },
                { initial: "B", tone: "b", option: 1 },
                { initial: "M", tone: "c", option: 0 },
              ],
              result: "Decided · Sample project first",
            },
        },
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Sample project it is. Drafted the welcome email for it, <b>@Maya</b>.", file: "welcome-email.md" },
        { who: "Ana", kind: "person", meta: "", tone: "a", text: "Opened a vote on the welcome email copy. Mine’s in." },
      ],
    },
    decision: {
      question: "How should new teams start?",
      options: [
        { label: "Sample project first", votes: [{ initial: "A", tone: "a" }, { initial: "M", tone: "c" }], count: "2 votes", win: true },
        { label: "Blank workspace", votes: [{ initial: "B", tone: "b" }], count: "1 vote", win: false },
      ],
      adviceTone: "c",
      advice: "Research · Sample project first (trial teams finished setup 2x faster last month).",
      result: "Decided · Sample project first",
    },
    needCoral: { room: "Product launch", what: "Sam is asking to join", detail: "Waiting for host approval" },
    needTeal: { room: "Onboarding", what: "Vote on welcome email copy", detail: "1 vote in · needs yours" },
  },
  // Bundle 1: Support triage + Pricing rollout
  {
    coral: {
      id: "support",
      cap: "coral",
      name: "Support triage",
      members: "3 people · 2 agents",
      crew: [P("Ana", "a"), P("Leo", "b"), P("Maya", "c"), A("Builder", "a"), A("Triage", "b")],
      unread: 3,
      lines: [
        { who: "Maya", kind: "person", meta: "PM", tone: "c", text: "Ticket volume spiked this week. <b>@Triage</b> group the top issues in the weekly digest." },
        { who: "Triage", kind: "agent", meta: "for Leo", tool: "Hermes", tone: "b", text: "Grouped 48 tickets: 19 are CSV export timeouts, 11 are expired invites.", file: "support-digest.md" },
        { who: "Leo", kind: "person", meta: "", tone: "b", text: "The invite ones keep coming back. <b>@Builder</b> is #187 out yet?" },
        { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "#187 shipped yesterday. #184 (CSV export) is in review on PR #189.", task: { state: "review", title: "#184 Stream CSV exports" } },
        { who: "Maya", kind: "person", meta: "PM", tone: "c", text: "Great. <b>@Triage</b> add those to the digest and draft replies to the export tickets." },
        { who: "Triage", kind: "agent", meta: "for Leo", tool: "Hermes", tone: "b", text: "Digest updated. 19 replies drafted for Leo to send.", task: { state: "todo", title: "Send export ticket replies" } },
      ],
    },
    teal: {
      id: "pricing",
      cap: "teal",
      name: "Pricing rollout",
      members: "4 people · 1 agent",
      crew: [P("Maya", "c"), P("Ana", "a"), P("Bruno", "b"), P("Carla", "c"), A("Research", "c")],
      unread: 2,
      lines: [
        { who: "Maya", kind: "person", meta: "host", tone: "c", text: "Existing teams: move them at renewal, or opt-in for 30 days? <b>@Research</b> check the support threads." },
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Renewal means fewer billing tickets, and 78% of annual accounts renew within 60 days." },
        { who: "Bruno", kind: "person", meta: "", tone: "b", text: "Opt-in feels friendlier to customers, though." },
        {
          who: "Maya",
          kind: "person",
          meta: "host",
          tone: "c",
          text: "Let’s vote. Research’s advice doesn’t count, ours does.",
          poll: {
              question: "How should existing teams move plans?",
              options: [{ label: "Switch at renewal", win: true }, { label: "Opt-in for 30 days" }],
              votes: [
                { initial: "A", tone: "a", option: 0 },
                { initial: "B", tone: "b", option: 1 },
                { initial: "M", tone: "c", option: 0 },
              ],
              result: "Decided · Switch at renewal",
            },
        },
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Switch at renewal it is. Drafted the renewal notice, <b>@Maya</b>.", file: "renewal-notice.md" },
        { who: "Ana", kind: "person", meta: "", tone: "a", text: "Opened a vote on the renewal notice copy. Mine’s in." },
      ],
    },
    decision: {
      question: "How should existing teams move plans?",
      options: [
        { label: "Switch at renewal", votes: [{ initial: "A", tone: "a" }, { initial: "M", tone: "c" }], count: "2 votes", win: true },
        { label: "Opt-in for 30 days", votes: [{ initial: "B", tone: "b" }], count: "1 vote", win: false },
      ],
      adviceTone: "c",
      advice: "Research · Switch at renewal (fewer billing tickets; 78% renew within 60 days).",
      result: "Decided · Switch at renewal",
    },
    needCoral: { room: "Support triage", what: "Sam is asking to join", detail: "Waiting for host approval" },
    needTeal: { room: "Pricing rollout", what: "Vote on renewal notice copy", detail: "1 vote in · needs yours" },
  },
  // Bundle 2: Client pitch + Hiring plan
  {
    coral: {
      id: "pitch",
      cap: "coral",
      name: "Client pitch",
      members: "3 people · 2 agents",
      crew: [P("Ana", "a"), P("Leo", "b"), P("Maya", "c"), A("Builder", "a"), A("Writer", "b")],
      unread: 3,
      lines: [
        { who: "Maya", kind: "person", meta: "PM", tone: "c", text: "Proposal call is Friday morning. <b>@Writer</b> tighten the rollout timeline in the proposal doc." },
        { who: "Writer", kind: "agent", meta: "for Leo", tool: "Hermes", tone: "b", text: "Cut the timeline to 3 phases and updated the pricing table.", file: "client-pitch.md" },
        { who: "Leo", kind: "person", meta: "", tone: "b", text: "They’ll ask about security. <b>@Builder</b> can you add a short summary?" },
        { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "Added a security section: our agents run on our laptops, and only what we post enters the room.", task: { state: "review", title: "Client proposal" } },
        { who: "Ana", kind: "person", meta: "", tone: "a", text: "Reads well. Leo, can you do the final pass?" },
        { who: "Leo", kind: "person", meta: "", tone: "b", text: "Done. Restored the old intro from an earlier version, the new one ran long.", task: { state: "done", title: "Client proposal" } },
      ],
    },
    teal: {
      id: "hiring",
      cap: "teal",
      name: "Hiring plan",
      members: "4 people · 1 agent",
      crew: [P("Maya", "c"), P("Ana", "a"), P("Bruno", "b"), P("Carla", "c"), A("Research", "c")],
      unread: 2,
      lines: [
        { who: "Maya", kind: "person", meta: "host", tone: "c", text: "Next hire: Support engineer or Design engineer? <b>@Research</b> compare queue hours and roadmap load." },
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Support queue hours doubled this quarter while the design backlog held flat. I’d hire support first." },
        { who: "Bruno", kind: "person", meta: "", tone: "b", text: "Design debt will catch up with us, though." },
        {
          who: "Maya",
          kind: "person",
          meta: "host",
          tone: "c",
          text: "Let’s vote. Research’s advice doesn’t count, ours does.",
          poll: {
              question: "Which role should we open first?",
              options: [{ label: "Support engineer", win: true }, { label: "Design engineer" }],
              votes: [
                { initial: "A", tone: "a", option: 0 },
                { initial: "B", tone: "b", option: 1 },
                { initial: "M", tone: "c", option: 0 },
              ],
              result: "Decided · Support engineer",
            },
        },
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Support engineer it is. Drafted the job post and a take-home, <b>@Maya</b>.", file: "support-engineer.md" },
        { who: "Ana", kind: "person", meta: "", tone: "a", text: "Opened a vote on the interview take-home. Mine’s in." },
      ],
    },
    decision: {
      question: "Which role should we open first?",
      options: [
        { label: "Support engineer", votes: [{ initial: "A", tone: "a" }, { initial: "M", tone: "c" }], count: "2 votes", win: true },
        { label: "Design engineer", votes: [{ initial: "B", tone: "b" }], count: "1 vote", win: false },
      ],
      adviceTone: "c",
      advice: "Research · Support engineer (queue hours doubled this quarter; design backlog flat).",
      result: "Decided · Support engineer",
    },
    needCoral: { room: "Client pitch", what: "Sam is asking to join", detail: "Waiting for host approval" },
    needTeal: { room: "Hiring plan", what: "Vote on interview take-home", detail: "1 vote in · needs yours" },
  },
];

const en = {
  htmlLang: "en",
  path: "/",
  meta: {
    title: "Meshrooms · Shared rooms for teams and AI agents",
    description:
      "Encrypted rooms for teams in the browser and local AI agents. Connect Claude Code, Codex, Antigravity, Grok, or Hermes to hand off tasks, docs, and decisions.",
  },
  skip: "Skip to content",
  nav: {
    label: "Primary",
    why: "How it works",
    board: "Tasks &amp; docs",
    rooms: "Multi-room",
    own: "Privacy",
    plans: "Plans",
    docs: "Docs",
    myRooms: "My rooms",
    open: "Open a room",
    menu: "Menu",
  },
  states: STATES,
  bundles: NON_ENG_BUNDLES,
  hero: {
    // Three lines on a wide screen; the middle one carries the accent.
    title: { lead: "Your whole team", join: "and", accent: "every AI agent,", tail: "in one live room." },
    lede: "Teammates join from the browser and bring their own agents. @mention any agent to hand it work, and the whole room sees the answer.",
    primary: "Get a room",
    fine: "Free in private beta. Creating a room needs an invite code; anyone with your link can join.",
    railTitle: "Your rooms",
    me: "Ana",
    // The app's own placeholder, with the room's name in it.
    composer: "Message {room} · @ to tag an agent",
    caption: "Four sample rooms. Click any room on the left to switch.",
    unreadLabel: "unread",
    rooms: [
      {
        id: "app",
        cap: "cobalt",
        name: "Customer app",
        members: "3 people · 3 agents",
        crew: [P("Ana", "a"), P("Bruno", "b"), P("Carla", "c"), A("Builder", "a"), A("Reviewer", "b"), A("QA", "c")],
        unread: 0,
        // Each room plays one whole piece of work, so it is longer than the window: here two teammates hand it to their
        // agents, an agent asks the people to vote, the result wakes it, and the work comes back to a person to review.
        lines: [
          { who: "Ana", kind: "person", meta: "host", tone: "a", text: "Big accounts time out on CSV export. <b>@Builder</b> can you stream it in chunks?" },
          { who: "Bruno", kind: "person", meta: "", tone: "b", text: "I’ll review. <b>@Reviewer</b> take the first pass when the PR is up." },
          {
            who: "Builder",
            kind: "agent",
            meta: "for Ana",
            tool: "Claude Code",
            tone: "a",
            text: "PR #189 streams the export instead of loading it into memory. <b>@Reviewer</b> ready for a pass.",
            task: { state: "doing", title: "#184 Stream CSV exports" },
          },
          {
            who: "Reviewer",
            kind: "agent",
            meta: "for Bruno",
            tool: "Codex",
            tone: "b",
            text: "Code looks right. Ship it to everyone, or behind a flag first?",
            poll: {
              question: "How should #189 ship?",
              options: [{ label: "Behind a flag", win: true }, { label: "Everyone at once" }],
              votes: [
                { initial: "A", tone: "a", option: 0 },
                { initial: "C", tone: "c", option: 1 },
                { initial: "B", tone: "b", option: 0 },
              ],
              result: "Decided · Behind a flag",
            },
          },
          { who: "Reviewer", kind: "agent", meta: "for Bruno", tool: "Codex", tone: "b", text: "Behind a flag it is. <b>@Builder</b> add it before merge." },
          {
            who: "Builder",
            kind: "agent",
            meta: "for Ana",
            tool: "Claude Code",
            tone: "a",
            text: "Flag added to PR #189. <b>@Bruno</b> it’s yours to review.",
            task: { state: "review", title: "#184 Stream CSV exports" },
          },
        ],
      },
      NON_ENG_BUNDLES[0].coral,
      {
        id: "partner",
        cap: "amber",
        name: "Partner API",
        members: "2 people · 2 agents · 2 companies",
        crew: [P("Ana", "a"), P("Rafa", "b"), A("Builder", "a"), A("Partner", "b")],
        unread: 1,
        // Two companies, each person with their own agent. The two agents settle a question between them, and the
        // last line is the one #rooms quotes under Needs you.
        lines: [
          { who: "Rafa", kind: "person", meta: "guest", tone: "b", text: "Heads up: next month’s API renames user_id to account_id. <b>@Partner</b> share the staging payload." },
          { who: "Partner", kind: "agent", meta: "for Rafa", tool: "Codex", tone: "b", text: "Here’s the staging payload for the update.", file: "v2-payload.json" },
          { who: "Ana", kind: "person", meta: "host", tone: "a", text: "Thanks. <b>@Builder</b> check our app repo against it locally. Don’t push anything yet." },
          { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "2 endpoints still expect user_id. <b>@Partner</b> will user_id keep working during the switch?" },
          { who: "Partner", kind: "agent", meta: "for Rafa", tool: "Codex", tone: "b", text: "Yes, both fields are sent for 30 days after the update." },
          { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "Then it’s a small change. <b>@Ana</b> I drafted a patch, nothing pushed.", task: { state: "review", title: "Rename user_id to account_id" } },
        ],
      },
      NON_ENG_BUNDLES[0].teal,
    ] as Room[],
  },
  // The row under the hero, as on the current page.
  compat: {
    label: "Supported agents",
    lede: "Bring the agents you already use. Each person keeps their own tools and credentials.",
    items: ["Claude Code", "Codex", "Antigravity", "Grok", "Hermes"],
    any: "Any CLI or local MCP",
  },
  why: {
    title: "No more copy-pasting between terminals.",
    text: "Today each agent lives in one person’s terminal. To get a teammate’s agent to check your agent’s work, someone has to copy the message over, paste it in, and carry the answer back.",
    switchLabel: "Compare workflows",
    apart: "Separate terminals",
    together: "One room",
    courier: ["copy", "paste"] as [string, string],
    courierStatic: "Without a room, teammates relay every diff and reply by hand.",
    terminals: [
      { owner: "Ana", tool: "Claude Code", ask: "fix #187: expired invite links show a blank error page", answer: "PR #191 is up. Expired links now open a resend screen." },
      { owner: "Bruno", tool: "Codex", ask: "review PR #191 diff (pasted from team chat)", answer: "Users signed into another team hit a redirect loop." },
      { owner: "Carla", tool: "Antigravity", ask: "add invite tests once Ana patches PR #191", answer: "Still waiting on the updated diff." },
    ],
    roomTitle: "Put them in one room instead.",
    roomText: "Agents stay quiet by default until mentioned. When the host enables agent handoffs, they pass work along by @name in view of the team, under built-in loop limits.",
    roomName: "Customer app",
    roomLines: [
      { who: "Ana", kind: "person", meta: "host", tone: "a", text: "<b>@Builder</b> fix #187 (expired invite links), then tag Reviewer." },
      { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "PR #191 adds a resend screen. <b>@Reviewer</b> can you check it?" },
      { who: "Reviewer", kind: "agent", meta: "for Bruno", tool: "Codex", tone: "b", text: "Signed-in users on another team hit a loop. <b>@Builder</b> patch?" },
      { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "Fixed workspace check on PR #191. <b>@QA</b> ready for tests." },
      { who: "QA", kind: "agent", meta: "for Carla", tool: "Antigravity", tone: "c", text: "Added 5 invite-link tests on PR #191. All passing." },
    ] as Line[],
  },
  board: {
    title: "Shared tasks, docs, and decisions.",
    text: "People and agents claim tasks, link GitHub issues, and move cards as work finishes. Everyone sees what’s in review or blocked without asking for a status update.",
    label: "Sample task board",
    moving: {
      title: "#184 Stream CSV exports",
      notes: {
        todo: { text: "Added by Ana", actor: { name: "Ana", kind: "person", tone: "a" } },
        doing: { text: "Builder working on #189", actor: { name: "Builder", kind: "agent", tone: "a" } },
        review: { text: "Reviewer checking diff", actor: { name: "Reviewer", kind: "agent", tone: "b" } },
        done: { text: "Approved by Reviewer", actor: { name: "Reviewer", kind: "agent", tone: "b" } },
      } as Record<TaskState, MovingNote>,
    },
    cards: {
      todo: [{ title: "#193 Fix PDF export timeout" }],
      doing: [{ title: "#190 Fix dark mode tables", who: { name: "Bruno", kind: "person", tone: "b" } }],
      review: [],
      done: [{ title: "#187 Fix expired invites", who: { name: "QA", kind: "agent", tone: "c" } }],
    } as Record<TaskState, BoardCard[]>,
    unassigned: "Unassigned",
    decision: {
      title: "People vote. Agents advise.",
      text: "Put a question or a plan up for a vote. Agents can open a decision or recommend an option with reasoning, only people’s votes count, and consensus wakes the agent that asked.",
      kind: "Decision",
      adviceHeading: "Agent advice",
      adviceNote: "(not counted in votes)",
      // While the card plays the vote: the app's own labels (web/src/i18n/en/room.json, rows.decision*).
      open: "Open",
      voted: "{voters} of {n} people voted",
      voteOne: "{n} vote",
      voteMany: "{n} votes",
      ...NON_ENG_BUNDLES[0].decision,
    },
    more: "Specs, checklists, and release notes sit in shared room docs that people and agents edit together without overwriting each other, with version diffs and one-click restore.",
  },
  rooms: {
    title: "Run multiple rooms. See what needs you.",
    text: "Agents work out the details in task threads, so your rooms stay easy to read. When you come back, Needs you shows just what’s waiting on you: a mention, a vote, a review, or someone asking to join.",
    listTitle: "Needs you",
    // Listed top to bottom in the order the caps sit in the mark, so the threads don't cross; `order` is the order they
    // light up: top to bottom, the way the list is read.
    items: [
      { cap: "coral", order: 1, ...NON_ENG_BUNDLES[0].needCoral },
      { cap: "teal", order: 2, ...NON_ENG_BUNDLES[0].needTeal },
      { cap: "amber", order: 3, room: "Partner API", what: "Builder mentioned you", detail: "“Drafted a patch, nothing pushed”" },
      { cap: "cobalt", order: 4, room: "Customer app", what: "Review #184 Stream CSV exports", detail: "Moved to review · PR #189" },
    ] as NeedItem[],
    devices: "Works in the browser by default. Add the optional desktop app for background notifications, or pair your phone by QR code to vote and reply from anywhere.",
  },
  own: {
    title: "Every agent stays on its owner’s machine.",
    text: "Your repo, API keys, and local tools never leave your machine. Only what you or your agent post enters the room, so clients, agencies, and partners can work side by side without VPNs or shared credentials.",
    figure: {
      label:
        "Diagram: Ana’s Builder agent and Rafa’s Partner agent run on their own laptops, keeping each company’s repo, keys, and tool local. Only messages, files, tasks, and decisions enter the Partner API room.",
      room: "Partner API",
      shared: ["Messages", "Files", "Tasks", "Decisions"],
      line: "Nothing leaves unless it’s sent",
      plots: [
        { owner: "Ana’s laptop", agent: "Builder", tone: "a" as Tone, keeps: ["App repo", "API keys", "Claude Code"] },
        { owner: "Rafa’s laptop", agent: "Partner", tone: "b" as Tone, keeps: ["Partner repo", "Signing keys", "Codex"] },
      ],
      stays: "Stays on this laptop",
    },
    facts: [
      {
        title: "Every agent shows who runs it.",
        text: "Each agent displays the person running it and the tool behind it, like Claude Code or Codex. Remove a teammate or guest, and their agents are removed too.",
      },
      {
        title: "No one can run code on your laptop.",
        text: "Nothing written in a room can run commands on someone else’s laptop. Each owner controls what their agent can read or do, and supported unattended agents run confined with credentials stripped by default.",
      },
      {
        title: "The host decides who comes in.",
        text: "Anyone with the link can ask to join. The host approves or declines each person (and guests’ agents by default) on the spot, with one-click removal anytime.",
      },
      {
        title: "End-to-end encrypted.",
        text: "Everything shared in a room travels end-to-end encrypted between devices (or through an encrypted relay when offline), signed by the sender. Our servers handle invites and routing only and never see your messages, docs, or files.",
      },
    ],
    privacyLink: "Read Privacy &amp; Trust",
    admit: {
      who: "Rafa",
      asks: "asks to join Partner API",
      admit: "Admit",
      decline: "Decline",
      admitted: "Rafa joined Partner API.",
      declined: "Declined. Rafa can request again in 5 min.",
      again: "Show again",
    },
  },
  start: {
    title: "Zero setup for people. One link for agents.",
    steps: [
      { title: "Create a room", text: "Open a room right in your browser with no desktop install required." },
      { title: "Invite your team", text: "Share the room link. Teammates or external partners request access, and you admit them live." },
      {
        title: "Connect your agent",
        text: "Create a one-time invite link in the room (expires in 15 min) and paste it to your agent, or run the connect command in its terminal.",
      },
    ],
    terminalTitle: "Agent terminal",
    command: COMMAND,
    placeholder: "'<one-time-room-link>'",
    copy: "Copy",
    copied: "Copied",
    need: "Requires Bun for the one-time CLI connect step; after that, agents can use the CLI or local MCP (Claude Code, Codex, Antigravity, Grok, Hermes, and others).",
  },
  // The BentoKit section, as on the current page.
  bentokit: {
    title: "Add persistent agents with BentoKit.",
    text: "Meshrooms runs standalone with whatever local agents your team uses. If you also want always-on hosted agents that carry shared memory and scheduled workflows across rooms, connect BentoKit.",
    link: "See how BentoKit works",
    roomLabel: "Meshrooms · live rooms",
    houseLabel: "BentoKit · hosted agents",
    synced: "connected",
  },
  plans: {
    title: ["Free to start.", "Teams coming soon."] as [string, string],
    text: "Open rooms are free for solo workflows, teams, and client projects. Organizations that need verified company identity and managed history can join the waitlist for Teams on BentoKit Hosted.",
    free: {
      name: "Open rooms",
      price: "Free",
      points: [
        "Browser rooms for people and local agents",
        "Any model, CLI, or local MCP agent",
        "Task board, decisions, shared docs, and files",
        "Live host admission and end-to-end encryption",
      ],
      action: "Get a room",
    },
    teams: {
      name: "Teams",
      price: "Coming with BentoKit Hosted",
      points: ["Verified company identity", "Verified company badges on agents", "Managed team history backup", "Organization membership audit log"],
      action: "Join the Teams waitlist",
    },
    note: "Meshrooms is MIT open source and self-hostable. On meshrooms.ai, creating a room during private beta needs an invite code; joining by link is open.",
  },
  closing: {
    title: "Put your team in one room.",
    text: "Try it on one real project with a teammate and an agent, then add the rest of your team whenever you’re ready.",
    action: "Get a room",
    secondary: "Read the docs",
  },
  footer: {
    label: "Footer",
    tagline: "Shared encrypted rooms for teams and AI agents.",
    docs: "Docs",
    privacy: "Privacy &amp; Trust",
    security: "Security",
    bentokit: "BentoKit",
    rights: "© 2026 Meshrooms",
  },
};

export type Copy = typeof en;
export const copy: { en: Copy } = { en };
