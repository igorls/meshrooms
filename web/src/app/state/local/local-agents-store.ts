import { Service, computed, inject, signal } from '@angular/core';
import type { AgentAppListing, CodexDelivery } from '@domain/browser/agent-app-listing';
import type { HarnessId, HarnessScan, LocalAgent, SessionListing } from '@domain/browser/source';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { ShareTicks } from '../../data-plane/protocol.model';
import { Visibility } from '../../platform/visibility';

@Service()
export class LocalAgentsStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly visibility = inject(Visibility);

  private readonly _agents = signal<readonly LocalAgent[]>([]);
  private readonly _approvalsWaiting = signal(0);
  private readonly _harnesses = signal<readonly HarnessScan[]>([]);
  private readonly _sessions = signal<Readonly<Partial<Record<HarnessId, SessionListing>>>>({});
  private readonly _apps = signal<AgentAppListing | null>(null);
  private readonly _busy = signal(false);
  private readonly _error = signal<unknown>(null);

  readonly agents = this._agents.asReadonly();
  readonly approvalsWaiting = this._approvalsWaiting.asReadonly();
  readonly harnesses = this._harnesses.asReadonly();
  readonly sessions = this._sessions.asReadonly();
  readonly apps = this._apps.asReadonly();
  readonly busy = this._busy.asReadonly();
  readonly error = this._error.asReadonly();
  readonly available = computed(() => this.plane.isLocal && !!this.plane.localAgents);

  async refresh(forceWhileHidden = false): Promise<void> {
    const api = this.plane.localAgents;
    if (!api) return;
    if (!forceWhileHidden && !this.visibility.visible()) return;
    this._error.set(null);
    try {
      const res = await api.list();
      this._agents.set(res.agents);
      this._approvalsWaiting.set(res.approvalsWaiting);
    } catch (error) {
      this._error.set(error);
    }
  }

  async refreshHarnesses(): Promise<void> {
    const api = this.plane.localAgents;
    if (!api) return;
    this._error.set(null);
    try {
      this._harnesses.set(await api.harnesses());
    } catch (error) {
      this._error.set(error);
    }
  }

  async loadSessions(harness: HarnessId): Promise<SessionListing | null> {
    const api = this.plane.localAgents;
    if (!api) return null;
    this._error.set(null);
    try {
      const listing = await api.sessions(harness);
      this._sessions.update(prev => ({ ...prev, [harness]: listing }));
      return listing;
    } catch (error) {
      this._error.set(error);
      return null;
    }
  }

  async refreshApps(): Promise<void> {
    const api = this.plane.agentApps;
    if (!api || !this.visibility.visible()) return;
    this._error.set(null);
    try {
      this._apps.set(await api.apps());
    } catch (error) {
      this._error.set(error);
    }
  }

  async createAgent(input: { readonly name: string; readonly harness: HarnessId; readonly model?: string }): Promise<LocalAgent | null> {
    const api = this.plane.localAgents;
    if (!api) return null;
    this._busy.set(true);
    this._error.set(null);
    try {
      const created = await api.create(input);
      await this.refresh(true);
      return created;
    } catch (error) {
      this._error.set(error);
      return null;
    } finally {
      this._busy.set(false);
    }
  }

  async removeAgent(identityId: string): Promise<void> {
    const api = this.plane.localAgents;
    if (!api) return;
    this._busy.set(true);
    this._error.set(null);
    try {
      await api.remove(identityId);
      await this.refresh(true);
    } catch (error) {
      this._error.set(error);
    } finally {
      this._busy.set(false);
    }
  }

  async putIntoRoom(roomId: string, identityId: string, share?: ShareTicks): Promise<{ readonly state: 'connected' | 'waiting' } | null> {
    const api = this.plane.localAgents;
    if (!api) return null;
    this._busy.set(true);
    this._error.set(null);
    try {
      const res = await api.putIntoRoom(roomId, identityId, share);
      await this.refresh(true);
      return res;
    } catch (error) {
      this._error.set(error);
      return null;
    } finally {
      this._busy.set(false);
    }
  }

  async bindSession(
    roomId: string,
    member: string,
    session: string
  ): Promise<{ readonly state: 'bound' | 'starting' } | { readonly approval: 'pending' } | null> {
    const api = this.plane.localAgents;
    if (!api) return null;
    this._busy.set(true);
    this._error.set(null);
    try {
      const res = await api.bind(roomId, member, session);
      await this.refresh(true);
      return res;
    } catch (error) {
      this._error.set(error);
      return null;
    } finally {
      this._busy.set(false);
    }
  }

  async unbindSession(roomId: string, member: string): Promise<void> {
    const api = this.plane.localAgents;
    if (!api) return;
    this._busy.set(true);
    this._error.set(null);
    try {
      await api.unbind(roomId, member);
      await this.refresh(true);
    } catch (error) {
      this._error.set(error);
    } finally {
      this._busy.set(false);
    }
  }

  async configureApp(harness: HarnessId, preference: { readonly enabled: boolean; readonly codexDelivery?: CodexDelivery }): Promise<void> {
    const api = this.plane.agentApps;
    if (!api) return;
    this._busy.set(true);
    this._error.set(null);
    try {
      await api.configureApp(harness, preference);
      await this.refreshApps();
    } catch (error) {
      this._error.set(error);
    } finally {
      this._busy.set(false);
    }
  }

  async resolveDelivery(id: string, action: 'received' | 'retry'): Promise<void> {
    const api = this.plane.agentApps;
    if (!api) return;
    this._busy.set(true);
    this._error.set(null);
    try {
      await api.resolveDelivery(id, action);
      await this.refreshApps();
    } catch (error) {
      this._error.set(error);
    } finally {
      this._busy.set(false);
    }
  }
}
