import { Injectable } from '@nestjs/common';
import { Effects, loadConfig, type Tx, withTx } from '@tickets/core';
import type { RuleDurations } from '@tickets/shared';
import { EffectsService } from './effects.service';
import { PrismaService } from './prisma.service';

/** Runs a domain operation in a transaction and dispatches its side effects after commit. */
@Injectable()
export class DomainService {
  constructor(
    readonly prisma: PrismaService,
    readonly effects: EffectsService,
  ) {}

  get durations(): RuleDurations {
    return loadConfig().durations;
  }

  async run<T>(fn: (tx: Tx, fx: Effects) => Promise<T>): Promise<T> {
    const fx = new Effects();
    const result = await withTx(this.prisma, (tx) => fn(tx, fx));
    await this.effects.dispatch(fx);
    return result;
  }

  /** Read-only work in a transaction (consistent snapshot, DB clock). */
  read<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTx(this.prisma, fn);
  }
}
