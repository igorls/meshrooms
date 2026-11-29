import { AGENTS_MENTION } from '@domain/collab';

export interface MentionOption {
  readonly key: string;
  readonly label: string;
  readonly detail: string;
  readonly agent: boolean;
}

export interface MentionParticipant {
  readonly id: string;
  readonly name: string;
  readonly role: 'human' | 'agent';
  readonly operatorId?: string;
  readonly machine?: string;
}

export interface MentionOptionLabels {
  readonly agent: string;
  readonly human: string;
  readonly yours: string;
  readonly allAgentsTemplate: string;
  readonly possessiveTemplate?: string;
}

const DEFAULT_LABELS: MentionOptionLabels = {
  agent: 'agent',
  human: 'human',
  yours: 'yours',
  allAgentsTemplate: 'all {n} agents',
};

export function buildMentionOptions(
  participants: readonly MentionParticipant[],
  viewerId?: string,
  labels: MentionOptionLabels = DEFAULT_LABELS
): MentionOption[] {
  const byId = new Map(participants.map(p => [p.id, p]));
  const agents = participants.filter(p => p.role === 'agent');
  const sorted = participants
    .filter(p => p.id !== viewerId)
    .sort((a, b) => (a.role === b.role ? 0 : a.role === 'agent' ? -1 : 1));

  const options: MentionOption[] = sorted.map(p => {
    const op = p.operatorId ? byId.get(p.operatorId) : undefined;
    let detail: string;
    if (p.role === 'agent') {
      if (op) {
        const owner = op.id === viewerId ? labels.yours : op.name;
        detail = `${labels.agent} · ${owner}`;
      } else {
        detail = labels.agent;
      }
    } else {
      detail = p.machine ? `${labels.human} · ${p.machine}` : labels.human;
    }
    return {
      key: p.id,
      label: p.name,
      detail,
      agent: p.role === 'agent',
    };
  });

  if (agents.length > 1) {
    options.push({
      key: AGENTS_MENTION,
      label: AGENTS_MENTION,
      detail: labels.allAgentsTemplate.replace('{n}', String(agents.length)),
      agent: true,
    });
  }

  return options;
}
