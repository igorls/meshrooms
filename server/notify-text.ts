/**
 * The words of the desktop notifications (notifications.ts), in the languages the page speaks. The daemon writes them,
 * since it knows what happened; the page tells it the person's language (the `locale` of notifications.json).
 * Everything a function is given (a name, a title, what someone wrote) is already one clean capped line.
 */
import type { AgentAttention } from './notifications';

export type NotifyLocale = 'en' | 'pt-BR';
export const NOTIFY_LOCALES: readonly NotifyLocale[] = ['en', 'pt-BR'];
export const notifyLocale = (value: unknown): NotifyLocale => value === 'pt-BR' ? 'pt-BR' : 'en';

/** How many of what a room's merged entry counts. */
export type CountWord = 'mention' | 'reply' | 'message' | 'needs-person' | 'decision' | 'task';
export type ReachWhy = 'offline' | 'relay-only' | 'not-listening' | 'no-check-in';

export type Words = {
  meshrooms: string; aRoom: string; someone: string; anAgent: string; unnamed: string;
  list(parts: string[]): string;
  /** "3 new mentions", "1 reply to you". */
  count(what: CountWord, n: number): string;
  waiting(n: number): string;
  updates(n: number): string;
  /** A room's merged entry: what it counted, and where. */
  inRoom(what: string, room: string): string;
  mention(sender: string, text: string): string;
  reply(sender: string, text: string): string;
  message(sender: string, text: string): string;
  /** With previews off: who, never what. */
  replyQuiet(sender: string): string;
  messageQuiet(sender: string): string;
  needsPerson(sender: string, text: string): string;
  joinPerson(name: string): string;
  joinAgent(name: string): string;
  ask(agent: string, title: string, high: boolean): string;
  asks(n: number): string;
  decision(question: string): string;
  decisionClosing(question: string, minutes: number): string;
  task(name: string, title: string): string;
  reach(agent: string, why: ReachWhy): string;
  reachSeveral(n: number): string;
  admitted: string; closed: string; removed: string;
  joined(name: string, agent: boolean): string;
  joinedSeveral(n: number): string;
  decided(question: string): string;
  decidedSeveral(n: number): string;
  approvalTitle(n: number): string;
  approvalIdentity(name: string): string;
  approvalBind(name: string): string;
  approvalsBody: string;
  agentTitle(agent: string): string;
  agentBody(state: AgentAttention, room: string, reason: string): string;
  agentsTitle(n: number): string;
  agentsBody(names: string[], more: boolean): string;
  remoteTitle: string; remoteBody(n: number): string;
  testTitle: string; testBody: string;
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const join = (parts: string[], and: string) => parts.length > 1 ? `${parts.slice(0, -1).join(', ')} ${and} ${parts.at(-1)}` : parts[0] ?? '';
const withText = (lead: string, text: string) => text ? `${lead}: ${text}` : `${lead}.`;

const EN_AGENT: Record<AgentAttention, string> = { paused: 'paused', 'approval-wall': 'stopped for an approval', halted: 'halted', failed: 'could not start its session',
  untrusted: 'stopped waking: its binding was changed outside Meshrooms,' };
const EN: Words = {
  meshrooms: 'Meshrooms', aRoom: 'a room', someone: 'Someone', anAgent: 'An agent', unnamed: 'unnamed',
  list: parts => join(parts, 'and'),
  count: (what, n) => ({
    mention: plural(n, 'new mention', 'new mentions'), reply: plural(n, 'reply to you', 'replies to you'), message: plural(n, 'new message', 'new messages'),
    'needs-person': plural(n, 'thread needs a person', 'threads need a person'), decision: plural(n, 'decision to vote on', 'decisions to vote on'),
    task: plural(n, 'task handed in', 'tasks handed in'),
  })[what],
  waiting: n => `${n} waiting to join`,
  updates: n => plural(n, 'update', 'updates'),
  inRoom: (what, room) => `${what} in ${room}`,
  mention: (sender, text) => withText(`${sender} mentioned you`, text),
  reply: (sender, text) => text ? `${sender} replied: ${text}` : `${sender} replied with a file.`,
  message: (sender, text) => text ? `${sender}: ${text}` : `${sender} sent a file.`,
  replyQuiet: sender => `${sender} replied to you.`,
  messageQuiet: sender => `${sender} sent a message.`,
  needsPerson: (sender, text) => withText(`${sender} needs a person`, text),
  joinPerson: name => `${name} asked to join.`,
  joinAgent: name => `${name}, an agent, is waiting to join.`,
  ask: (agent, title, high) => withText(high ? `${agent} asks you, and marks it high risk` : `${agent} asks you`, title),
  asks: n => `${plural(n, 'request', 'requests')} from your agents wait for an answer.`,
  decision: question => withText('A decision needs your vote', question),
  decisionClosing: (question, minutes) => withText(`A decision closes in ${plural(minutes, 'minute', 'minutes')} and needs your vote`, question),
  task: (name, title) => withText(`${name} handed in a task`, title),
  reach: (agent, why) => `${agent} can't be reached: ${{ offline: 'it is off the room', 'relay-only': 'it is connected to the room with no direct channel to you — check the relay and TURN', 'not-listening': 'its session stopped listening', 'no-check-in': 'it stopped checking in while it was working' }[why]}.`,
  reachSeveral: n => `${n} of your agents can't be reached.`,
  admitted: 'You were let in.', closed: 'This room was closed.', removed: 'You were removed from this room.',
  joined: (name, agent) => agent ? `${name}, an agent, joined.` : `${name} joined.`,
  joinedSeveral: n => `${n} joined.`,
  decided: question => withText('A decision closed', question),
  decidedSeveral: n => `${n} decisions closed.`,
  approvalTitle: n => n === 1 ? 'Approval waiting' : `${n} approvals waiting`,
  approvalIdentity: name => `An agent asks for a new agent, ${name}. Approve or reject it in the Meshrooms app.`,
  approvalBind: name => `Binding ${name} to an existing session waits for you in the Meshrooms app.`,
  approvalsBody: 'Approve or reject them in the Meshrooms app.',
  agentTitle: agent => `${agent} needs attention`,
  agentBody: (state, room, reason) => `It ${EN_AGENT[state]} in ${room}${reason ? `: ${reason}` : '.'}`,
  agentsTitle: n => `${plural(n, 'agent change needs', 'agent changes need')} attention`,
  agentsBody: (names, more) => `${names.join(', ')}${more ? ' and others' : ''}. Open Review to see them.`,
  remoteTitle: 'Remote control',
  remoteBody: n => n === 1 ? 'One of your devices ran a prompt on this computer.' : `Your devices ran ${n} prompts on this computer.`,
  testTitle: 'Notifications are on', testBody: 'This is how Meshrooms tells you when something needs you.',
};

const PT_AGENT: Record<AgentAttention, string> = { paused: 'foi pausado', 'approval-wall': 'parou para uma aprovação', halted: 'foi interrompido', failed: 'não conseguiu iniciar a sessão',
  untrusted: 'parou de ser acordado, porque o vínculo foi alterado fora do Meshrooms,' };
const PT: Words = {
  meshrooms: 'Meshrooms', aRoom: 'uma sala', someone: 'Alguém', anAgent: 'Um agente', unnamed: 'sem nome',
  list: parts => join(parts, 'e'),
  count: (what, n) => ({
    mention: plural(n, 'nova menção', 'novas menções'), reply: plural(n, 'resposta para você', 'respostas para você'), message: plural(n, 'nova mensagem', 'novas mensagens'),
    'needs-person': plural(n, 'conversa precisa de uma pessoa', 'conversas precisam de uma pessoa'), decision: plural(n, 'decisão para votar', 'decisões para votar'),
    task: plural(n, 'tarefa entregue', 'tarefas entregues'),
  })[what],
  waiting: n => `${n} aguardando para entrar`,
  updates: n => plural(n, 'novidade', 'novidades'),
  inRoom: (what, room) => `${what} em ${room}`,
  mention: (sender, text) => withText(`${sender} mencionou você`, text),
  reply: (sender, text) => text ? `${sender} respondeu: ${text}` : `${sender} respondeu com um arquivo.`,
  message: (sender, text) => text ? `${sender}: ${text}` : `${sender} enviou um arquivo.`,
  replyQuiet: sender => `${sender} respondeu a você.`,
  messageQuiet: sender => `${sender} enviou uma mensagem.`,
  needsPerson: (sender, text) => withText(`${sender} precisa de uma pessoa`, text),
  joinPerson: name => `${name} pediu para entrar.`,
  joinAgent: name => `${name}, um agente, aguarda para entrar.`,
  ask: (agent, title, high) => withText(high ? `${agent} pergunta a você, e marcou como alto risco` : `${agent} pergunta a você`, title),
  asks: n => n === 1 ? '1 pedido dos seus agentes aguarda resposta.' : `${n} pedidos dos seus agentes aguardam resposta.`,
  decision: question => withText('Uma decisão precisa do seu voto', question),
  decisionClosing: (question, minutes) => withText(`Uma decisão encerra em ${plural(minutes, 'minuto', 'minutos')} e precisa do seu voto`, question),
  task: (name, title) => withText(`${name} entregou uma tarefa`, title),
  reach: (agent, why) => `${agent} não responde: ${{ offline: 'está fora da sala', 'relay-only': 'está conectado à sala, mas sem canal direto com você — verifique o relay e o TURN', 'not-listening': 'a sessão parou de ouvir a sala', 'no-check-in': 'parou de dar sinal enquanto trabalhava' }[why]}.`,
  reachSeveral: n => `${n} dos seus agentes não respondem.`,
  admitted: 'Você foi aceito na sala.', closed: 'Esta sala foi encerrada.', removed: 'Você foi removido desta sala.',
  joined: (name, agent) => agent ? `${name}, um agente, entrou.` : `${name} entrou.`,
  joinedSeveral: n => `${n} entraram.`,
  decided: question => withText('Uma decisão foi encerrada', question),
  decidedSeveral: n => `${n} decisões foram encerradas.`,
  approvalTitle: n => n === 1 ? 'Aprovação pendente' : `${n} aprovações pendentes`,
  approvalIdentity: name => `Um agente pede um novo agente, ${name}. Aprove ou recuse no aplicativo Meshrooms.`,
  approvalBind: name => `O vínculo de ${name} a uma sessão existente aguarda você no aplicativo Meshrooms.`,
  approvalsBody: 'Aprove ou recuse no aplicativo Meshrooms.',
  agentTitle: agent => `${agent} precisa de atenção`,
  agentBody: (state, room, reason) => `Ele ${PT_AGENT[state]} em ${room}${reason ? `: ${reason}` : '.'}`,
  agentsTitle: n => n === 1 ? '1 mudança de agente precisa de atenção' : `${n} mudanças de agentes precisam de atenção`,
  agentsBody: (names, more) => `${names.join(', ')}${more ? ' e outros' : ''}. Abra a Revisão para ver.`,
  remoteTitle: 'Controle remoto',
  remoteBody: n => n === 1 ? 'Um dos seus dispositivos executou um comando neste computador.' : `Seus dispositivos executaram ${n} comandos neste computador.`,
  testTitle: 'As notificações estão ativas', testBody: 'É assim que o Meshrooms avisa quando algo precisa de você.',
};

export const notifyWords = (locale: NotifyLocale): Words => locale === 'pt-BR' ? PT : EN;
