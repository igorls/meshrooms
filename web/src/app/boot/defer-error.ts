import { Component, OnInit, inject } from '@angular/core';
import { LoadFailure } from './load-failure';

@Component({
  selector: 'mr-defer-error',
  template: ``,
  styleUrl: './defer-error.css',
})
export class DeferError implements OnInit {
  private readonly loadFailure = inject(LoadFailure);

  ngOnInit(): void {
    this.loadFailure.fromChunk(new Error('Deferred chunk failed to load'));
  }
}
