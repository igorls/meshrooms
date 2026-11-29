import { Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Copy } from '../platform/i18n/copy';
import { RoomsShell } from '../features/shell/shell';
import { Button } from '../ui/button/button';

@Component({
  selector: 'mr-not-found',
  imports: [RouterLink, Button, RoomsShell],
  templateUrl: './not-found.html',
  styleUrl: './not-found.css',
})
export class NotFound {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('common');
}
