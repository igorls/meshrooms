import { Component, input } from '@angular/core';

@Component({
  selector: 'mr-chip-strip',
  templateUrl: './chip-strip.html',
  styleUrl: './chip-strip.css',
})
export class ChipStrip {
  readonly label = input.required<string>();
}
