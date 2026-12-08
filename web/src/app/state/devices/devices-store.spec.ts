import { TestBed } from '@angular/core/testing';
import { CONTROL_DB_NAME } from '../prefs/storage-names';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { DevicesStore } from './devices-store';

describe('DevicesStore & ControlStorage', () => {
  it('uses additive control DB name and exposes control support from DataPlane', () => {
    expect(CONTROL_DB_NAME).toBe(['meshrooms', 'control', 'v1'].join('-'));

    const fakePlane = {
      isLocal: false,
      label: 'Mock',
      control: {
        getSelf: async () => ({}) as never,
        createEnrolment: async () => ({
          url: ['meshrooms', '//control?v=2'].join(':'),
          secret: new Uint8Array(32),
          expiresAt: Date.now() + 60_000,
        }),
        openEnrolled: async () => ({}) as never,
        connect: async () => ({
          state: 'closed' as const,
          peers: { peers: [], offers: [] },
          start: () => undefined,
          stop: () => undefined,
          relink: () => undefined,
          askPeers: () => undefined,
          send: async () => undefined,
        }),
      },
    } as unknown as DataPlane;

    TestBed.configureTestingModule({
      providers: [
        DevicesStore,
        { provide: DATA_PLANE, useValue: fakePlane },
      ],
    });

    const store = TestBed.inject(DevicesStore);
    expect(store.supported()).toBe(true);
    expect(store.machines()).toEqual([]);
  });

  it("on the desktop app's page the person device is the controller: its machines, its enrolment, and the requests go through it", async () => {
    type Callbacks = Parameters<NonNullable<DataPlane["control"]>["connect"]>[0];
    const laptop = { device: "a".repeat(64), name: "Laptop", platform: "darwin", enrolledAt: 1 };
    const office = { device: "b".repeat(64), name: "Office desktop", platform: "linux", enrolledAt: 2 };
    let listed = [laptop];
    let callbacks: Callbacks | undefined;
    const sent: { to: string; packet: Record<string, unknown> }[] = [];
    const removed: string[] = [];
    let cancelled = 0;
    const fakePlane = {
      isLocal: true,
      label: "Mock",
      control: {
        getSelf: () => Promise.reject(new Error("never")),
        openEnrolled: () => Promise.reject(new Error("never")),
        createEnrolment: async () => ({ url: "link", secret: new Uint8Array(0), expiresAt: Date.now() + 60_000 }),
        enrolmentWords: async (_enrolment: unknown, code: string) => {
          if (code !== "acorn actor adapt agent") throw Object.assign(new Error("Type the four words"), { code: "control-enrol-code" });
          return "attic fossil radar candy actor";
        },
        device: {
          origin: async () => "https://rooms.example",
          machines: async () => listed,
          remove: async (device: string) => { removed.push(device); },
          cancelEnrolment: async () => { cancelled++; },
        },
        connect: async (given: Callbacks) => {
          callbacks = given;
          return {
            state: "ready" as const,
            peers: { peers: [], offers: [] },
            start: () => undefined,
            stop: () => undefined,
            relink: () => undefined,
            askPeers: () => undefined,
            send: async (to: string, packet: unknown) => { sent.push({ to, packet: packet as Record<string, unknown> }); },
          };
        },
      },
    } as unknown as DataPlane;
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [DevicesStore, { provide: DATA_PLANE, useValue: fakePlane }] });
    const store = TestBed.inject(DevicesStore);
    expect(store.viaDevice()).toBe(true);

    // The machines and the service are the device's: nothing is read from this page's own storage.
    await store.connect("", "");
    expect(store.machines()).toEqual([laptop]);
    expect(store.serviceOrigin()).toBe("https://rooms.example");

    // An answer from just before the enrolment began says nothing about it; the device ending it does.
    await store.startEnrolment("", "My computer");
    callbacks!.onMachines!([laptop], false);
    expect(store.enrolment()).not.toBeNull();
    callbacks!.onMachines!([laptop], true);
    // The machine is enrolled there: the enrolment ends here, and the new machine is asked what it is.
    listed = [laptop, office];
    callbacks!.onMachines!(listed, false);
    expect(store.enrolment()).toBeNull();
    expect(store.machines()).toEqual([laptop, office]);
    await vi.waitFor(() => {
      expect(sent.at(-1)).toMatchObject({ to: office.device, packet: { t: "request", op: "hello" } });
    });
    // Its answer comes back through the device, by the request's id.
    callbacks!.onPacket(office.device, { v: 1, t: "reply", id: sent.at(-1)!.packet["id"], ok: true, machine: { name: "Office desktop", platform: "linux" },
      harnesses: [], capabilities: [], policy: { enabled: true, harnesses: ["claude"] }, trusted: true });
    await vi.waitFor(() => {
      expect(store.hellos()[office.device]).toMatchObject({ trusted: true, policy: { enabled: true } });
    });

    // The words come only from the code the app on the other computer shows: none before it, none for a wrong one.
    await store.startEnrolment("", "My computer");
    expect(store.words()).toBeNull();
    expect(await store.showWords("acorn actor adapt alarm")).toBeNull();
    expect(store.words()).toBeNull();
    expect(store.error()).toMatchObject({ code: "control-enrol-code" });
    expect(await store.showWords("acorn actor adapt agent")).toBe("attic fossil radar candy actor");
    expect(store.words()).toBe("attic fossil radar candy actor");
    expect(store.error()).toBeNull();

    // Cancelling and removing are asked of the device; a cancelled enrolment's words go with it.
    store.cancelEnrolment();
    expect(store.words()).toBeNull();
    expect(cancelled).toBe(1);
    await store.startEnrolment("", "My computer");
    store.cancelEnrolment();
    expect(cancelled).toBe(2);
    await store.removeMachine(laptop.device);
    expect(removed).toEqual([laptop.device]);
    expect(store.machines()).toEqual([office]);
  });

  it("shows the words only for the code as typed now: an edit clears them at once, and a late answer for an older code is dropped", async () => {
    const pending = new Map<string, (words: string) => void>();
    const fakePlane = {
      isLocal: false,
      label: "Mock",
      control: {
        getSelf: async () => ({}) as never,
        openEnrolled: async () => ({}) as never,
        createEnrolment: async () => ({ url: "link", secret: new Uint8Array(32), expiresAt: Date.now() + 60_000 }),
        // Each code's words arrive when the test says, so an older answer can come after a newer request.
        enrolmentWords: (_enrolment: unknown, code: string) => new Promise<string>(resolve => pending.set(code, resolve)),
        connect: async () => ({}) as never,
      },
    } as unknown as DataPlane;
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [DevicesStore, { provide: DATA_PLANE, useValue: fakePlane }] });
    const store = TestBed.inject(DevicesStore);
    await store.startEnrolment("https://rooms.example", "Laptop");

    // Code A: its words show.
    const a = store.showWords("acorn actor adapt agent");
    pending.get("acorn actor adapt agent")!("words for code a");
    expect(await a).toBe("words for code a");
    expect(store.words()).toBe("words for code a");

    // Edited to B: A's words go at once.
    store.codeChanged();
    expect(store.words()).toBeNull();

    // A asked again, then B: A's answer arriving after B was asked is never shown.
    const lateA = store.showWords("acorn actor adapt agent");
    store.codeChanged();
    const b = store.showWords("acorn actor adapt alarm");
    pending.get("acorn actor adapt agent")!("stale words for a");
    expect(await lateA).toBeNull();
    expect(store.words()).toBeNull();
    pending.get("acorn actor adapt alarm")!("words for code b");
    expect(await b).toBe("words for code b");
    expect(store.words()).toBe("words for code b");

    // Editing the field without asking again drops an answer still on its way, too.
    const c = store.showWords("whale wolf yacht zebra");
    store.codeChanged();
    pending.get("whale wolf yacht zebra")!("words for code c");
    expect(await c).toBeNull();
    expect(store.words()).toBeNull();
  });
});
