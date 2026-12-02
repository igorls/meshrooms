import { DOCUMENT } from '@angular/common';
import { Service, inject } from '@angular/core';
import { prepareOffer, type DirectOffer } from '@domain/browser/direct';
import { canPickSaveFile, dropPrivate, newSink, reopenSink, saveFile } from '@domain/browser/direct-sinks';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import type { DirectSend, DirectView } from '../../../data-plane/protocol.model';

/**
 * Direct files for the room page (docs/flows/direct-files.md): where a download is written (a file the person picks on
 * Chromium, the browser's private storage elsewhere), and the engine's download, sharing and saving behind the cards.
 * While anything is downloading or shared, leaving the page asks first: closing it would stop the transfer.
 */
@Service()
export class DirectFiles {
  private readonly plane = inject(DATA_PLANE);
  private readonly direct = this.plane.direct;

  /** This page connects to peers itself, so it can send and receive direct files. */
  readonly available = !!this.direct;
  /** Chromium asks where to save before the download starts; elsewhere the finished file is saved after. */
  readonly picksFile = canPickSaveFile();

  constructor() {
    inject(DOCUMENT).defaultView?.addEventListener('beforeunload', event => {
      if (this.direct?.busy()) event.preventDefault();
    });
  }

  /** Hashes a file into its offer, one piece in memory at a time; `progress` gets the fraction done. */
  async prepare(file: File, progress: (done: number) => void): Promise<DirectSend> {
    const { offer, manifest } = await prepareOffer(file, file.name, progress);
    return { offer, manifest, source: file };
  }

  watch(roomId: string, listener: () => void): () => void {
    return this.direct?.on(roomId, listener) ?? (() => undefined);
  }

  state(roomId: string, manifest: string): DirectView {
    return this.direct?.state(roomId, manifest) ?? {};
  }

  /** Call from a click: on Chromium the save picker needs the gesture. */
  async download(roomId: string, offer: DirectOffer): Promise<void> {
    const made = await newSink(offer);
    if (!made) return;
    this.need().download(roomId, offer, made.sink, made.place);
  }

  /** Picks up a paused download, or one saved from an earlier visit (which may ask for permission again). */
  async resume(roomId: string, offer: DirectOffer): Promise<void> {
    const view = this.state(roomId, offer.manifest);
    if (view.download?.state === 'resumable') {
      if (!view.place) return;
      this.need().download(roomId, offer, await reopenSink(view.place, offer), view.place);
    } else {
      this.direct?.pause(roomId, offer.manifest, false);
    }
  }

  pause(roomId: string, manifest: string): void {
    this.direct?.pause(roomId, manifest, true);
  }

  /** Cancels a download, or removes a finished one; a file in the browser's private storage goes with it. */
  async cancel(roomId: string, manifest: string): Promise<void> {
    const place = await this.direct?.cancel(roomId, manifest);
    if (place) await dropPrivate(place);
  }

  /** Hands over a finished private file; after a reload it is read from the browser's private storage again. */
  async save(roomId: string, offer: DirectOffer): Promise<void> {
    const file = await this.direct?.file(roomId, offer.manifest);
    if (file) await saveFile(file, offer.name);
  }

  stop(roomId: string, manifest: string): void {
    this.direct?.stop(roomId, manifest);
  }

  /** Shares an offer again from the same file, checked piece by piece against the offer's manifest. */
  async shareAgain(roomId: string, offer: DirectOffer, file: File, progress: (done: number) => void): Promise<void> {
    const { manifest } = await prepareOffer(file, file.name, progress);
    await this.need().share(roomId, offer, manifest, file);
  }

  private need() {
    if (!this.direct) throw new Error('Direct files aren’t available on this page.');
    return this.direct;
  }
}
