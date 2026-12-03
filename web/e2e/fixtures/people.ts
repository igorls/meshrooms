import type { Browser, BrowserContext, Page } from '@playwright/test';

export interface PersonSession {
  readonly name: string;
  readonly context: BrowserContext;
  readonly page: Page;
  companion(): Promise<Page>;
  close(): Promise<void>;
}

export class PeopleFactory {
  private readonly sessions: PersonSession[] = [];
  private nextIpOctet = 10;

  constructor(
    private readonly browser: Browser,
    private readonly locale: string,
    private readonly timezoneId: string,
    /** Runs on each person's first page, before the test uses it (see requirePeerConnections). */
    private readonly onPage?: (page: Page) => Promise<void>
  ) {}

  async create(name: string): Promise<PersonSession> {
    const octet = this.nextIpOctet++;
    // RFC 5737 TEST-NET-2 address per person so each context gets its own rate bucket
    const ip = `198.51.100.${octet}`;
    const context = await this.browser.newContext({
      locale: this.locale,
      timezoneId: this.timezoneId,
      extraHTTPHeaders: { 'X-Real-IP': ip },
    });
    const page = await context.newPage();
    await this.onPage?.(page);
    const session: PersonSession = {
      name,
      context,
      page,
      companion: () => context.newPage(),
      close: () => context.close(),
    };
    this.sessions.push(session);
    return session;
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.sessions.map(s => s.close().catch(() => undefined)));
    this.sessions.length = 0;
  }
}
