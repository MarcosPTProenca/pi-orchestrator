// keep: trava de fim de turno do orquestrador: só o aviso que continuou pendente através de um fim de turno inteiro recebe nudge, com teto de MAX_NUDGES seguidos.
const MAX_NUDGES = 2;

export class TurnEndBackstop {
  private seenAtLastEnd = new Set<string>();
  private nudgesInRow = 0;

  constructor(private readonly max = MAX_NUDGES) {}

  // keep: devolve os avisos a cutucar neste fim de turno. Quem chama envia o nudge e marca a entrega.
  onTurnEnd<T extends { key: string }>(pending: readonly T[]): T[] {
    const stuck = pending.filter((p) => this.seenAtLastEnd.has(p.key));
    this.seenAtLastEnd = new Set(pending.map((p) => p.key));
    if (pending.length === 0) this.nudgesInRow = 0;
    if (stuck.length === 0) return [];
    if (this.nudgesInRow >= this.max) return [];
    this.nudgesInRow += 1;
    return stuck;
  }

  // keep: entrada real do operador (não um nudge) zera o teto.
  onUserInput(): void {
    this.nudgesInRow = 0;
  }
}
