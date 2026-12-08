import { Component, input } from '@angular/core';
import { Icon } from '../icon/icon';

/** The company a person holds a seat of, as the room service confirmed it. */
@Component({
  selector: 'span[mrCompanyBadge]',
  imports: [Icon],
  templateUrl: './company-badge.html',
  styleUrl: './company-badge.css',
  host: { class: 'mr-company-badge' },
})
export class CompanyBadge {
  readonly name = input.required<string>();
}
