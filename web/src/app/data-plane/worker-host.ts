export function createDataWorker(): Worker {
  return new Worker(new URL('../../worker/data.worker', import.meta.url), {
    type: 'module',
    name: 'meshrooms-data',
  });
}
