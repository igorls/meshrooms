import { Tab, TabContent, TabList, TabPanel, Tabs } from '@angular/aria/tabs';
import { Component, computed, input, model } from '@angular/core';
import { Glider } from '../glider/glider';
import { Icon } from '../icon/icon';
import type { TabSwitchOption, TabSwitchTone } from './tab-switch.model';

export type { TabSwitchOption, TabSwitchTone } from './tab-switch.model';

interface TabSwitchItem<T> {
  readonly option: TabSwitchOption<T>;
  readonly key: string;
  readonly selected: boolean;
}

@Component({
  selector: 'mr-tab-switch',
  imports: [Tabs, TabList, Tab, TabPanel, TabContent, Glider, Icon],
  templateUrl: './tab-switch.html',
  styleUrl: './tab-switch.css',
})
export class TabSwitch<T = string> {
  readonly options = input.required<readonly TabSwitchOption<T>[]>();
  readonly value = model.required<T>();
  readonly ariaLabel = input.required<string>();
  readonly variant = input<'pill' | 'cards'>('pill');
  /** `dark` sits on the rail's navy (the invite masthead). */
  readonly surface = input<'light' | 'dark'>('light');

  protected readonly items = computed<readonly TabSwitchItem<T>[]>(() => {
    const current = this.value();
    return this.options().map((option, index) => ({
      option,
      key: typeof option.value === 'string' ? option.value : String(index),
      selected: option.value === current,
    }));
  });

  protected readonly activeIndex = computed(() => {
    const idx = this.items().findIndex(item => item.selected);
    return idx >= 0 ? idx : 0;
  });

  protected readonly selectedKey = computed(() => this.items().at(this.activeIndex())?.key);

  protected readonly activeTone = computed<TabSwitchTone>(
    () => this.items().at(this.activeIndex())?.option.tone ?? 'default'
  );

  protected onTabChange(key: string | undefined): void {
    if (key === undefined) return;
    const match = this.items().find(item => item.key === key);
    if (match && match.option.value !== this.value()) {
      this.value.set(match.option.value);
    }
  }
}
