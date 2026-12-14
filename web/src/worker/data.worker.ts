/// <reference lib="webworker" />
import { queryHistory, type HistoryRequest } from '@domain/browser/room-map';
import { PAIR_WORDS } from '@domain/browser/pair-word-list';
import { qrMatrix } from '@domain/browser/qr';

declare const MR_PERF_HOOKS: boolean;

const workerSelf = self as unknown as DedicatedWorkerGlobalScope;

if (typeof MR_PERF_HOOKS !== 'undefined' && MR_PERF_HOOKS) {
  workerSelf.addEventListener('securitypolicyviolation', event => {
    const violation = event as Event & { violatedDirective?: string; blockedURI?: string };
    workerSelf.postMessage({
      type: 'csp-violation',
      violatedDirective: violation.violatedDirective ?? '',
      blockedURI: violation.blockedURI ?? '',
    });
  });
}

let historyRows: HistoryRequest['rows'];
workerSelf.addEventListener('message', (event: MessageEvent<unknown>) => {
  const payload = event.data as { type?: string } | null | undefined;
  if (payload?.type === 'history') {
    const request = event.data as HistoryRequest;
    historyRows = request.rows ?? historyRows;
    workerSelf.postMessage({ id: request.id, page: queryHistory(historyRows ?? [], request.query) });
  }
  if (payload?.type === 'ping') {
    workerSelf.postMessage({
      type: 'pong',
      wordCount: PAIR_WORDS.length,
      qrSize: qrMatrix('meshrooms').length,
    });
  }
});
