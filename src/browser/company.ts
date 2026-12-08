import { cleanDisplayName, type BrowserMember, type MemberCompany } from './protocol';

/**
 * A company as it may be shown: its name cleaned as a member's name is, so invisible or direction-changing characters
 * can't disguise it. Nothing when it is malformed or its name is blank.
 */
function shown(company: MemberCompany | undefined): MemberCompany | undefined {
  if (typeof company?.id !== 'string' || !company.id || typeof company.name !== 'string') return undefined;
  const name = cleanDisplayName(company.name);
  return name ? { id: company.id, name } : undefined;
}

/**
 * The company a member appears under: a person's own, an agent's operator's. An agent never has one of its own, nor lends
 * one, so it loses the company the moment its operator does.
 */
export function companyOf(member: BrowserMember | undefined, byId: ReadonlyMap<string, BrowserMember>): MemberCompany | undefined {
  if (!member) return undefined;
  if (member.role !== 'agent') return shown(member.company);
  const operator = member.operatorId ? byId.get(member.operatorId) : undefined;
  return operator?.role === 'agent' ? undefined : shown(operator?.company);
}

/** One company's people in a room, each followed by the agents they operate; `company` is null for private accounts. */
export type CompanyGroup = { company: MemberCompany | null; rows: { member: BrowserMember; under: boolean }[]; people: number; agents: number };

/**
 * The room's members by company, for a room where more than one is present: the viewer's company first, the others by
 * name, people with no company last. Null when everyone is of one company, or nobody has one: the list then stays as
 * it is. An agent whose operator has left the room goes with the people who have no company.
 */
export function companyGroups(people: readonly BrowserMember[], agents: readonly BrowserMember[], selfId: string | undefined): CompanyGroup[] | null {
  const byId = new Map(people.map(p => [p.id, p]));
  const groups = new Map<string, CompanyGroup>();
  const groupFor = (company: MemberCompany | undefined) => {
    const key = company?.id ?? '';
    let group = groups.get(key);
    if (!group) groups.set(key, group = { company: company ?? null, rows: [], people: 0, agents: 0 });
    return group;
  };
  for (const person of people) {
    const group = groupFor(companyOf(person, byId));
    group.rows.push({ member: person, under: false });
    group.people++;
    for (const agent of agents) if (agent.operatorId === person.id) { group.rows.push({ member: agent, under: true }); group.agents++; }
  }
  if (groups.size < 2) return null;
  for (const agent of agents) if (!agent.operatorId || !byId.has(agent.operatorId)) { const group = groupFor(undefined); group.rows.push({ member: agent, under: false }); group.agents++; }
  const own = selfId ? companyOf(byId.get(selfId), byId)?.id : undefined;
  const rank = (g: CompanyGroup) => (!g.company ? 2 : g.company.id === own ? 0 : 1);
  return [...groups.values()].sort((a, b) => rank(a) - rank(b) || (a.company?.name ?? '').localeCompare(b.company?.name ?? ''));
}
