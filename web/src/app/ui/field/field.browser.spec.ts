import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TestbedHarnessEnvironment } from '@angular/cdk/testing/testbed';
import { FormField, form, required } from '@angular/forms/signals';
import { Field } from './field';
import { FieldHarness } from './field.harness';

@Component({
  imports: [Field, FormField],
  template: `
    <mr-field label="Room name" hint="Visible to everyone in the room">
      <input class="mr-field-control" [formField]="modelForm.roomName" />
    </mr-field>
  `,
})
class FieldHost {
  readonly data = signal({ roomName: '' });
  readonly modelForm = form(this.data, path => {
    required(path.roomName, { message: 'Room name is required' });
  });
}

describe('mr-field', () => {
  it('binds Signal Forms [formField] invalid state to aria-invalid, aria-describedby, and error display', async () => {
    const fixture = TestBed.createComponent(FieldHost);
    await fixture.whenStable();
    const harness = await TestbedHarnessEnvironment.loader(fixture).getHarness(FieldHarness);

    expect(await harness.getLabelText()).toBe('Room name');
    expect(await harness.getHintText()).toBe('Visible to everyone in the room');
    expect(await harness.isControlInvalid()).toBe(false);
    expect(await harness.getErrorText()).toBeNull();

    const input = fixture.nativeElement.querySelector('input') as HTMLInputElement;
    const label = fixture.nativeElement.querySelector('label') as HTMLLabelElement;
    expect(label.getAttribute('for')).toBe(input.id);

    fixture.componentInstance.modelForm.roomName().markAsTouched();
    await fixture.whenStable();

    expect(await harness.isControlInvalid()).toBe(true);
    expect(await harness.getErrorText()).toBe('Room name is required');
    const describedBy = input.getAttribute('aria-describedby') ?? '';
    expect(describedBy).toContain('-hint');
    expect(describedBy).toContain('-error');

    fixture.componentInstance.data.set({ roomName: 'Design review' });
    await fixture.whenStable();

    expect(await harness.isControlInvalid()).toBe(false);
    expect(await harness.getErrorText()).toBeNull();
  });
});
