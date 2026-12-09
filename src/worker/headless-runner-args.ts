// keep: o orquestrador passa "<socket> pi <args>"; o executável pi é tirado daqui, para o shim não repassar "pi" como argumento do pi.
export function parseRunnerArgs(argv: string[]): { socketPath: string | undefined; piArgs: string[] } {
  const [socketPath, exe, ...rest] = argv;
  return { socketPath, piArgs: exe === "pi" ? rest : [exe, ...rest].filter((a): a is string => a !== undefined) };
}
