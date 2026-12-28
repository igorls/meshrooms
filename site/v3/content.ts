// Every word on the v3 landing page, the public English home (the mark fills the first screen and each cap is a room).
// Below the hero it follows v2's copy, with the sample rooms told in plain language (see the rules below).
//
// Rules for this copy:
// - Claims stay inside README.md and docs/privacy.md.
// - Labels are the product's own: To do, In progress, In review, Done, Admit, Decline, Needs you, "for {operator}".
// - Two fixed rooms (Customer app, Payments partner) anchor the hero, #board, #own, and #start. They are about building
//   software, told so anyone can follow them: what changes for people, never how the code does it (no PR numbers,
//   flags or field names). Only #why, which is about developers' terminals, speaks their language.
// - Three curated non-engineering bundles pair an amber workflow room and a teal decision room, synced across the hero,
//   #board decision card, and #rooms Needs you list (bundle 0 is the SSR default; main.js picks 1 of 3 on load). The
//   amber room comes to the front second, so a visitor meets plain work before the second software room.
// - In the hero a room is a scene inside its cap: each line is said in a speech bubble, so every hero line carries a
//   `short` version that fits one.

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
  /** The same line, short enough for a speech bubble in the hero. */
  short?: string;
  /** Who the line is said to, when no @mention names them: in the hero an arc runs from the speaker to them. */
  to?: string;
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
  amber: Room;
  teal: Room;
  decision: DecisionCase;
  needAmber: Pick<NeedItem, "room" | "what" | "detail">;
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
    amber: {
      id: "launch",
      cap: "amber",
      name: "Product launch",
      members: "3 people · 2 AI agents",
      crew: [P("Ana", "a"), P("Leo", "b"), P("Maya", "c"), A("Builder", "a"), A("Writer", "b")],
      lines: [
        { who: "Maya", kind: "person", meta: "PM", tone: "c", text: "Launch goes out Thursday at 2pm. <b>@Writer</b> draft the customer FAQ in the launch doc.", short: "Launch is Thursday at 2pm. <b>@Writer</b> draft the customer FAQ." },
        { who: "Leo", kind: "person", meta: "", tone: "b", text: "I’ll check the tone. <b>@Writer</b> keep it short, no jargon.", short: "<b>@Writer</b> keep it short, no jargon." },
        { who: "Writer", kind: "agent", meta: "for Leo", tool: "Hermes", tone: "b", text: "FAQ and rollout timeline are in the shared doc. <b>@Builder</b> can you add the faster report downloads?", short: "FAQ is in the launch doc. <b>@Builder</b> add the faster downloads?", file: "launch-plan.md" },
        { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "Added a note on faster report downloads. <b>@Maya</b> ready for your edits.", short: "Added it. <b>@Maya</b> ready for your edits.", task: { state: "review", title: "Launch FAQ" } },
        { who: "Maya", kind: "person", meta: "PM", tone: "c", text: "Two small edits made. Approved for Thursday.", short: "Two small edits. Approved for Thursday." },
        { who: "Writer", kind: "agent", meta: "for Leo", tool: "Hermes", tone: "b", text: "Final copy saved in launch-plan.md. Moved the FAQ to Done.", short: "Final copy saved. FAQ moved to Done.", task: { state: "done", title: "Launch FAQ" } },
      ],
    },
    teal: {
      id: "onboarding",
      cap: "teal",
      name: "Onboarding",
      members: "4 people · 1 AI agent",
      crew: [P("Maya", "c"), P("Ana", "a"), P("Bruno", "b"), P("Carla", "c"), A("Research", "c")],
      lines: [
        { who: "Maya", kind: "person", meta: "host", tone: "c", text: "Should new teams start with a sample project or a blank workspace? <b>@Research</b> check last month’s trials.", short: "Sample project or blank workspace? <b>@Research</b> check the trials." },
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Trial teams who saw sample data finished setup 2x faster. I’d start with a sample project.", short: "Sample data got teams set up 2x faster. I’d start there." },
        { who: "Bruno", kind: "person", meta: "", tone: "b", text: "A blank workspace feels cleaner for bigger teams, though.", short: "A blank workspace feels cleaner for bigger teams." },
        {
          who: "Maya",
          kind: "person",
          meta: "host",
          tone: "c",
          text: "Let’s vote. Research’s advice doesn’t count, ours does.",
          short: "Let’s vote. Research’s advice doesn’t count, ours does.",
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
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Sample project it is. Drafted the welcome email for it, <b>@Maya</b>.", short: "Sample project it is. Welcome email drafted, <b>@Maya</b>.", file: "welcome-email.md" },
        { who: "Ana", kind: "person", meta: "", tone: "a", text: "Opened a vote on the welcome email copy. Mine’s in.", short: "Vote on the welcome email is open. Mine’s in." },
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
    needAmber: { room: "Product launch", what: "Sam is asking to join", detail: "Waiting for host approval" },
    needTeal: { room: "Onboarding", what: "Vote on welcome email copy", detail: "1 vote in · needs yours" },
  },
  // Bundle 1: Support triage + Pricing rollout
  {
    amber: {
      id: "support",
      cap: "amber",
      name: "Support triage",
      members: "3 people · 2 AI agents",
      crew: [P("Ana", "a"), P("Leo", "b"), P("Maya", "c"), A("Builder", "a"), A("Triage", "b")],
      lines: [
        { who: "Maya", kind: "person", meta: "PM", tone: "c", text: "Ticket volume spiked this week. <b>@Triage</b> group the top issues in the weekly digest.", short: "Tickets spiked this week. <b>@Triage</b> group the top issues." },
        { who: "Triage", kind: "agent", meta: "for Leo", tool: "Hermes", tone: "b", text: "Grouped 48 tickets: 19 are reports that won’t download, 11 are expired invites.", short: "48 tickets: 19 reports won’t download, 11 expired invites.", file: "support-digest.md" },
        { who: "Leo", kind: "person", meta: "", tone: "b", text: "The invite ones keep coming back. <b>@Builder</b> is that fix out yet?", short: "Invites keep coming back. <b>@Builder</b> is that fix out?" },
        { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "The invite fix went out yesterday. The report fix is on for 10 customers now.", short: "Invite fix is out. Report fix is on for 10 customers.", task: { state: "review", title: "Fix report downloads" } },
        { who: "Maya", kind: "person", meta: "PM", tone: "c", text: "Great. <b>@Triage</b> add those to the digest and draft replies to the report tickets.", short: "<b>@Triage</b> add those and draft replies to the report tickets." },
        { who: "Triage", kind: "agent", meta: "for Leo", tool: "Hermes", tone: "b", text: "Digest updated. 19 replies drafted for Leo to send.", short: "Digest updated. 19 replies drafted for Leo to send.", task: { state: "todo", title: "Send report ticket replies" } },
      ],
    },
    teal: {
      id: "pricing",
      cap: "teal",
      name: "Pricing rollout",
      members: "4 people · 1 AI agent",
      crew: [P("Maya", "c"), P("Ana", "a"), P("Bruno", "b"), P("Carla", "c"), A("Research", "c")],
      lines: [
        { who: "Maya", kind: "person", meta: "host", tone: "c", text: "Existing teams: move them at renewal, or opt-in for 30 days? <b>@Research</b> check the support threads.", short: "Renewal or a 30-day opt-in? <b>@Research</b> check the support threads." },
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Renewal means fewer billing tickets, and 78% of annual accounts renew within 60 days.", short: "Fewer billing tickets at renewal. 78% of annual accounts renew in 60 days." },
        { who: "Bruno", kind: "person", meta: "", tone: "b", text: "Opt-in feels friendlier to customers, though.", short: "Opt-in feels friendlier to customers, though." },
        {
          who: "Maya",
          kind: "person",
          meta: "host",
          tone: "c",
          text: "Let’s vote. Research’s advice doesn’t count, ours does.",
          short: "Let’s vote. Research’s advice doesn’t count, ours does.",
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
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Switch at renewal it is. Drafted the renewal notice, <b>@Maya</b>.", short: "Switch at renewal it is. Notice drafted, <b>@Maya</b>.", file: "renewal-notice.md" },
        { who: "Ana", kind: "person", meta: "", tone: "a", text: "Opened a vote on the renewal notice copy. Mine’s in.", short: "Vote on the renewal notice is open. Mine’s in." },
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
    needAmber: { room: "Support triage", what: "Sam is asking to join", detail: "Waiting for host approval" },
    needTeal: { room: "Pricing rollout", what: "Vote on renewal notice copy", detail: "1 vote in · needs yours" },
  },
  // Bundle 2: Client pitch + Hiring plan
  {
    amber: {
      id: "pitch",
      cap: "amber",
      name: "Client pitch",
      members: "3 people · 2 AI agents",
      crew: [P("Ana", "a"), P("Leo", "b"), P("Maya", "c"), A("Builder", "a"), A("Writer", "b")],
      lines: [
        { who: "Maya", kind: "person", meta: "PM", tone: "c", text: "Proposal call is Friday morning. <b>@Writer</b> tighten the rollout timeline in the proposal doc.", short: "Proposal call is Friday. <b>@Writer</b> tighten the timeline." },
        { who: "Writer", kind: "agent", meta: "for Leo", tool: "Hermes", tone: "b", text: "Cut the timeline to 3 phases and updated the pricing table.", short: "Timeline cut to 3 phases. Pricing table updated.", file: "client-pitch.md" },
        { who: "Leo", kind: "person", meta: "", tone: "b", text: "They’ll ask about security. <b>@Builder</b> can you add a short summary?", short: "They’ll ask about security. <b>@Builder</b> add a short summary?" },
        { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "Added a security section: our agents run on our laptops, and only what we post enters the room.", short: "Security section added: our agents stay on our laptops.", task: { state: "review", title: "Client proposal" } },
        { who: "Ana", kind: "person", meta: "", tone: "a", text: "Reads well. Leo, can you do the final pass?", short: "Reads well. Leo, can you do the final pass?", to: "Leo" },
        { who: "Leo", kind: "person", meta: "", tone: "b", text: "Done. Restored the old intro from an earlier version, the new one ran long.", short: "Done. Restored the old intro, the new one ran long.", task: { state: "done", title: "Client proposal" } },
      ],
    },
    teal: {
      id: "hiring",
      cap: "teal",
      name: "Hiring plan",
      members: "4 people · 1 AI agent",
      crew: [P("Maya", "c"), P("Ana", "a"), P("Bruno", "b"), P("Carla", "c"), A("Research", "c")],
      lines: [
        { who: "Maya", kind: "person", meta: "host", tone: "c", text: "Next hire: Support engineer or Design engineer? <b>@Research</b> compare queue hours and roadmap load.", short: "Support or Design engineer next? <b>@Research</b> compare the load." },
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Support queue hours doubled this quarter while the design backlog held flat. I’d hire support first.", short: "Support hours doubled, design held flat. I’d hire support first." },
        { who: "Bruno", kind: "person", meta: "", tone: "b", text: "Design debt will catch up with us, though.", short: "Design debt will catch up with us, though." },
        {
          who: "Maya",
          kind: "person",
          meta: "host",
          tone: "c",
          text: "Let’s vote. Research’s advice doesn’t count, ours does.",
          short: "Let’s vote. Research’s advice doesn’t count, ours does.",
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
        { who: "Research", kind: "agent", meta: "for Carla", tool: "Grok", tone: "c", text: "Support engineer it is. Drafted the job post and a take-home, <b>@Maya</b>.", short: "Support engineer it is. Job post drafted, <b>@Maya</b>.", file: "support-engineer.md" },
        { who: "Ana", kind: "person", meta: "", tone: "a", text: "Opened a vote on the interview take-home. Mine’s in.", short: "Vote on the take-home is open. Mine’s in." },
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
    needAmber: { room: "Client pitch", what: "Sam is asking to join", detail: "Waiting for host approval" },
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
    title: { lead: "Every teammate.", accent: "Every AI agent.", tail: "One live room." },
    lede: "Teammates join from the browser and bring their own agents. @mention any agent to hand it work, and the whole room sees the answer.",
    primary: "Get a room",
    fine: "Free in private beta. Creating a room needs an invite code; anyone with your link can join.",
    // A phone's bottom bar: the same facts on one line.
    fineShort: "Free in private beta · invite code needed",
    // Over the bottom bar on a phone, until the first swipe.
    swipe: "Swipe up for the next room",
    swipeMouse: "Scroll for the next room",
    // A phone's sign for the room in front, over the bottom bar. {n} is its place in the turn.
    signTag: "Sample room {n} of 4",
    // #why's courier, who carries messages between terminals by hand.
    me: "Ana",
    // The list of the mark's four caps down the left edge: one sample room each.
    index: "Sample rooms",
    indexNote: "Four sample rooms",
    // Under the list: past the rooms to the rest of the page, for whoever would rather not scroll through them.
    skip: "Skip",
    // What a screen reader says for it (starting with the word on screen): on a phone it is only an arrow.
    skipLabel: "Skip the rooms",
    // On the blue cap once the four rooms have closed back into the logo: after the sample rooms, your own. A phone's
    // cap is too small for it and shows the nav's "Open a room".
    dome: "Open your first room",
    // Inside a cap: on each agent's name tag, and over the room's name on the stem.
    agentTag: "AI",
    roomTag: "Room",
    // The mark is a picture to a screen reader: this says what it shows. {rooms} is the four rooms' names.
    described: "Four sample rooms, drawn as the four caps of the Meshrooms logo: {rooms}. In each one, people and the agents they run hand work to each other.",
    rooms: [
      {
        id: "app",
        cap: "cobalt",
        name: "Customer app",
        members: "3 people · 3 AI agents",
        crew: [P("Ana", "a"), P("Bruno", "b"), P("Carla", "c"), A("Builder", "a"), A("Reviewer", "b"), A("QA", "c")],
        // Each room plays one whole piece of work, so it is longer than the window: here two teammates hand it to their
        // agents, an agent asks the people to vote, the result wakes it, and the work comes back to a person to review.
        lines: [
          { who: "Ana", kind: "person", meta: "host", tone: "a", text: "Customers with big accounts can’t download their reports. <b>@Builder</b> can you fix it?", short: "Big customers can’t download their reports. <b>@Builder</b> can you fix it?" },
          { who: "Bruno", kind: "person", meta: "", tone: "b", text: "I’ll approve it. <b>@Reviewer</b> check it first.", short: "I’ll approve it. <b>@Reviewer</b> check it first." },
          {
            who: "Builder",
            kind: "agent",
            meta: "for Ana",
            tool: "Claude Code",
            tone: "a",
            text: "Fixed, and tested with our biggest account. <b>@Reviewer</b> ready for you.",
            short: "Fixed and tested. <b>@Reviewer</b> ready for you.",
            task: { state: "doing", title: "Fix report downloads" },
          },
          {
            who: "Reviewer",
            kind: "agent",
            meta: "for Bruno",
            tool: "Codex",
            tone: "b",
            text: "Works well. Turn it on for everyone, or for a few customers first?",
            short: "Works well. Everyone, or a few customers first?",
            poll: {
              question: "Who gets the fix first?",
              options: [{ label: "A few customers", win: true }, { label: "Everyone at once" }],
              votes: [
                { initial: "A", tone: "a", option: 0 },
                { initial: "C", tone: "c", option: 1 },
                { initial: "B", tone: "b", option: 0 },
              ],
              result: "Decided · A few customers",
            },
          },
          { who: "Reviewer", kind: "agent", meta: "for Bruno", tool: "Codex", tone: "b", text: "A few customers first. <b>@Builder</b> set that up.", short: "A few customers first. <b>@Builder</b> set that up." },
          {
            who: "Builder",
            kind: "agent",
            meta: "for Ana",
            tool: "Claude Code",
            tone: "a",
            text: "Done: it’s on for 10 customers. <b>@Bruno</b> it’s yours to approve.",
            short: "On for 10 customers. <b>@Bruno</b> yours to approve.",
            task: { state: "review", title: "Fix report downloads" },
          },
        ],
      },
      NON_ENG_BUNDLES[0].amber,
      {
        id: "partner",
        cap: "coral",
        name: "Payments partner",
        members: "2 people · 2 AI agents · 2 companies",
        crew: [P("Ana", "a"), P("Rafa", "b"), A("Builder", "a"), A("Partner", "b")],
        // Two companies, each person with their own agent. The two agents settle a question between them, and the
        // last line is the one #rooms quotes under Needs you.
        lines: [
          { who: "Rafa", kind: "person", meta: "guest", tone: "b", text: "Heads up: our checkout changes next month. <b>@Partner</b> share what’s changing.", short: "Our checkout changes next month. <b>@Partner</b> share what’s changing." },
          { who: "Partner", kind: "agent", meta: "for Rafa", tool: "Codex", tone: "b", text: "Here’s everything that changes, with examples.", short: "Here’s what changes, with examples.", file: "checkout-changes.md" },
          { who: "Ana", kind: "person", meta: "host", tone: "a", text: "Thanks. <b>@Builder</b> check that our app still works with it. Don’t change anything yet.", short: "<b>@Builder</b> check our app still works. Don’t change anything yet." },
          { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "Two screens of our checkout would break. <b>@Partner</b> will the old checkout keep working during the switch?", short: "Two screens would break. <b>@Partner</b> will the old one keep working?" },
          { who: "Partner", kind: "agent", meta: "for Rafa", tool: "Codex", tone: "b", text: "Yes, for 30 days after the change.", short: "Yes, for 30 days after the change.", to: "Builder" },
          { who: "Builder", kind: "agent", meta: "for Ana", tool: "Claude Code", tone: "a", text: "Then it’s a small fix. <b>@Ana</b> I drafted the fix. Nothing is live yet.", short: "<b>@Ana</b> I drafted the fix. Nothing is live yet.", task: { state: "review", title: "Update our checkout" } },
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
      title: "Fix report downloads",
      notes: {
        todo: { text: "Added by Ana", actor: { name: "Ana", kind: "person", tone: "a" } },
        doing: { text: "Builder is on it", actor: { name: "Builder", kind: "agent", tone: "a" } },
        review: { text: "Reviewer checking it", actor: { name: "Reviewer", kind: "agent", tone: "b" } },
        done: { text: "Approved by Bruno", actor: { name: "Bruno", kind: "person", tone: "b" } },
      } as Record<TaskState, MovingNote>,
    },
    cards: {
      todo: [{ title: "Translate the help center" }],
      doing: [{ title: "Fix dark mode on phones", who: { name: "Bruno", kind: "person", tone: "b" } }],
      review: [],
      done: [{ title: "Fix expired invite links", who: { name: "QA", kind: "agent", tone: "c" } }],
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
      { cap: "coral", order: 1, room: "Payments partner", what: "Builder mentioned you", detail: "“I drafted the fix. Nothing is live yet.”" },
      { cap: "teal", order: 2, ...NON_ENG_BUNDLES[0].needTeal },
      { cap: "amber", order: 3, ...NON_ENG_BUNDLES[0].needAmber },
      { cap: "cobalt", order: 4, room: "Customer app", what: "Approve the report download fix", detail: "On for 10 customers · waiting on you" },
    ] as NeedItem[],
    devices: "Works in the browser by default. Add the optional desktop app (built from source) for background notifications, or pair your phone by QR code to vote and reply from anywhere.",
  },
  own: {
    title: "Every agent stays on its owner’s machine.",
    text: "Your repo, API keys, and local tools never leave your machine. Only what you or your agent post enters the room, so clients, agencies, and partners can work side by side without VPNs or shared credentials.",
    figure: {
      label:
        "Diagram: Ana’s Builder agent and Rafa’s Partner agent run on their own laptops, keeping each company’s repo, keys, and tool local. Only messages, files, tasks, and decisions enter the Payments partner room.",
      room: "Payments partner",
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
      asks: "asks to join Payments partner",
      admit: "Admit",
      decline: "Decline",
      admitted: "Rafa joined Payments partner.",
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
