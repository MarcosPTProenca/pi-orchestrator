// keep: o executor do Promise roda na hora e converte erro síncrono em rejeição, preservando o contrato de função async sem await.
export function asPromise<T>(body: () => T): Promise<T> {
  return new Promise<T>((resolve) => resolve(body()));
}
