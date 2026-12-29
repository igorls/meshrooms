import type { Locator, Page } from '@playwright/test';

/** The Work panel's Files: the room's documents, what was shared in the chat, and its repositories. */
export class FilesPage {
  constructor(private readonly page: Page) {}

  root(): Locator {
    return this.page.locator('mr-documents-panel');
  }

  shared(): Locator {
    return this.root().locator('section[mrSharedFiles]');
  }

  sharedFileRows(): Locator {
    return this.shared().locator('.mr-shared-files__file');
  }

  moreFilesButton(): Locator {
    return this.shared().locator('.mr-shared-files__more');
  }

  imagesGrid(): Locator {
    return this.shared().locator('.mr-shared-images__grid');
  }

  repoInput(): Locator {
    return this.shared().locator('#mr-repo-name');
  }

  pinRepoButton(): Locator {
    return this.shared().locator('.mr-shared-files__repo-form button[type="submit"]');
  }

  repoList(): Locator {
    return this.shared().locator('.mr-shared-files__repo-list');
  }
}
