import { ComponentHarness } from '@angular/cdk/testing';

export class StepsHarness extends ComponentHarness {
  static hostSelector = 'ol[mrSteps]';

  async getRole(): Promise<string | null> {
    return (await this.host()).getAttribute('role');
  }

  async getStepLabels(): Promise<string[]> {
    const els = await this.locatorForAll('.mr-steps__label')();
    return Promise.all(els.map(e => e.text()));
  }

  async getStepStatuses(): Promise<string[]> {
    const items = await this.locatorForAll('.mr-steps__item')();
    const classes = await Promise.all(items.map(i => i.getAttribute('class')));
    return classes.map(cls => {
      const m = /\bis-(done|now|todo|bad)\b/.exec(cls ?? '');
      return m ? m[1] : 'unknown';
    });
  }
}
