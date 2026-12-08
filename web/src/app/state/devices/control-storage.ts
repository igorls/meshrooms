import type { EnrolledMachine } from '@domain/browser/control-client';
import type { HarnessId } from '@domain/browser/source';
import { CONTROL_DB_NAME } from '../prefs/storage-names';

const DB_VERSION = 1;
const STORE_MACHINES = 'machines';
const STORE_TURNS = 'turns';
const INDEX_SESSION = 'sessionKey';

export interface EnrolledMachineRecord extends EnrolledMachine {
  readonly enrolledAt: number;
}

/** A machine as the screens show it. The desktop app's page has only this much: the person device keeps the keys. */
export type MachineRecord = Pick<EnrolledMachineRecord, 'device' | 'name' | 'platform' | 'enrolledAt'>;

export type RemoteTurnStatus = 'running' | 'done' | 'failed';

export interface RemoteTurnRecord {
  readonly turnId: string;
  readonly requestId: string;
  readonly sessionKey: string;
  readonly machineDevice: string;
  readonly harness: HarnessId;
  readonly sessionId: string;
  readonly prompt: string;
  readonly reply?: string;
  readonly status: RemoteTurnStatus;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly truncated?: boolean;
  readonly at: number;
  readonly updatedAt: number;
}

export const turnSessionKey = (machineDevice: string, harness: HarnessId, sessionId: string): string =>
  `${machineDevice}:${harness}:${sessionId}`;

export class ControlStorage {
  private dbPromise: Promise<IDBDatabase> | undefined;

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const forget = () => {
        if (this.dbPromise === opening) this.dbPromise = undefined;
      };
      const req = indexedDB.open(CONTROL_DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_MACHINES)) {
          db.createObjectStore(STORE_MACHINES, { keyPath: 'device' });
        }
        if (!db.objectStoreNames.contains(STORE_TURNS)) {
          const turns = db.createObjectStore(STORE_TURNS, { keyPath: 'turnId' });
          turns.createIndex(INDEX_SESSION, 'sessionKey', { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = forget;
        db.onversionchange = () => {
          db.close();
          forget();
        };
        resolve(db);
      };
      req.onerror = () => {
        forget();
        reject(req.error ?? new Error('Failed to open control storage'));
      };
      req.onblocked = () => {
        forget();
        reject(new Error('Control storage open blocked'));
      };
    });
    this.dbPromise = opening;
    return opening;
  }

  private async tx(storeNames: string[], mode: IDBTransactionMode): Promise<IDBTransaction> {
    const db = await this.openDb();
    try {
      return db.transaction(storeNames, mode);
    } catch {
      this.dbPromise = undefined;
      return (await this.openDb()).transaction(storeNames, mode);
    }
  }

  async listMachines(): Promise<EnrolledMachineRecord[]> {
    const tx = await this.tx([STORE_MACHINES], 'readonly');
    const store = tx.objectStore(STORE_MACHINES);
    return new Promise((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => {
        const list = (req.result as EnrolledMachineRecord[] | undefined) ?? [];
        resolve([...list].sort((a, b) => a.enrolledAt - b.enrolledAt));
      };
      req.onerror = () => {
        reject(req.error ?? new Error('Failed to read enrolled machines'));
      };
    });
  }

  async saveMachine(record: EnrolledMachineRecord): Promise<void> {
    const tx = await this.tx([STORE_MACHINES], 'readwrite');
    tx.objectStore(STORE_MACHINES).put(record);
    await awaitTx(tx);
  }

  async removeMachine(deviceId: string): Promise<void> {
    const tx = await this.tx([STORE_MACHINES], 'readwrite');
    tx.objectStore(STORE_MACHINES).delete(deviceId);
    await awaitTx(tx);
  }

  async listTurns(machineDevice: string, harness: HarnessId, sessionId: string): Promise<RemoteTurnRecord[]> {
    const key = turnSessionKey(machineDevice, harness, sessionId);
    const tx = await this.tx([STORE_TURNS], 'readonly');
    const index = tx.objectStore(STORE_TURNS).index(INDEX_SESSION);
    return new Promise((resolve, reject) => {
      const req = index.getAll(key);
      req.onsuccess = () => {
        const list = (req.result as RemoteTurnRecord[] | undefined) ?? [];
        resolve([...list].sort((a, b) => a.at - b.at));
      };
      req.onerror = () => {
        reject(req.error ?? new Error('Failed to read remote turns'));
      };
    });
  }

  async saveTurn(record: RemoteTurnRecord): Promise<void> {
    const tx = await this.tx([STORE_TURNS], 'readwrite');
    tx.objectStore(STORE_TURNS).put(record);
    await awaitTx(tx);
  }

  async updateTurn(turnId: string, patch: Partial<RemoteTurnRecord>): Promise<RemoteTurnRecord | undefined> {
    const tx = await this.tx([STORE_TURNS], 'readwrite');
    const store = tx.objectStore(STORE_TURNS);
    const existing = await new Promise<RemoteTurnRecord | undefined>((resolve, reject) => {
      const req = store.get(turnId);
      req.onsuccess = () => {
        resolve(req.result as RemoteTurnRecord | undefined);
      };
      req.onerror = () => {
        reject(req.error ?? new Error('Failed to read turn'));
      };
    });
    if (!existing) return undefined;
    const updated: RemoteTurnRecord = { ...existing, ...patch };
    store.put(updated);
    await awaitTx(tx);
    return updated;
  }

  close(): void {
    const pending = this.dbPromise;
    this.dbPromise = undefined;
    void pending?.then(db => { db.close(); }).catch(() => undefined);
  }
}

function awaitTx(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => { resolve(); };
    tx.onabort = () => { reject(tx.error ?? new Error('Control storage transaction aborted')); };
    tx.onerror = () => { reject(tx.error ?? new Error('Control storage transaction failed')); };
  });
}
