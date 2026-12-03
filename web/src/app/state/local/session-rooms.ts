import type { LocalAgent } from '@domain/browser/source';

/** A room that one of this computer's agents serves from a harness session. */
export interface SessionRoomLink {
  readonly roomId: string;
  readonly title: string | null;
  readonly agentName: string;
  readonly state: string;
}

/** The rooms each harness session serves, keyed `harness:sessionId`. */
export function buildRoomsBySessionMap(
  agents: readonly LocalAgent[]
): ReadonlyMap<string, readonly SessionRoomLink[]> {
  const map = new Map<string, SessionRoomLink[]>();
  for (const agent of agents) {
    for (const room of agent.rooms) {
      const sessionId = room.binding.session;
      if (!sessionId) continue;
      const key = `${agent.harness}:${sessionId}`;
      const list = map.get(key) ?? [];
      list.push({
        roomId: room.roomId,
        title: room.title,
        agentName: agent.name,
        state: room.state,
      });
      map.set(key, list);
    }
  }
  return map;
}
