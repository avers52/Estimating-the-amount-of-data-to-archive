import { Injectable, Logger, OnModuleDestroy, OnModuleInit, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { CompressionAlgorithm } from './entities/compression-algorithm.entity';

const BATCH_SIZE = 100;
const TTL_SECONDS = 24 * 60 * 60;
const LOCK_MS = 60_000;

export interface FeedEntry {
  id: number;
  position: number;
  batchPosition: number;
  batchSize: number;
}

@Injectable()
export class RedisFeedService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisFeedService.name);
  private readonly redis = createClient({
    url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
    socket: { connectTimeout: 5000, reconnectStrategy: retries => retries < 5 ? Math.min(200 * (retries + 1), 2000) : new Error('Redis unavailable') },
  });

  constructor(@InjectRepository(CompressionAlgorithm) private readonly repo: Repository<CompressionAlgorithm>) {
    this.redis.on('error', error => this.logger.error(error.message));
  }

  async onModuleInit() { await this.redis.connect(); }
  async onModuleDestroy() { if (this.redis.isOpen) await this.redis.quit(); }

  // Do not expose the real session ID in Redis key names. Guest and user feeds are isolated.
  private prefix(sessionId: string, userId?: number) {
    const hash = createHash('sha256').update(sessionId).digest('hex');
    return `archive:feed:${hash}:${userId ? `user:${userId}` : 'guest'}`;
  }

  private async withLock<T>(prefix: string, work: () => Promise<T>): Promise<T> {
    const key = `${prefix}:lock`;
    const token = randomUUID();
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await this.redis.set(key, token, { NX: true, PX: LOCK_MS })) {
        try { return await work(); }
        finally {
          await this.redis.eval('if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end', { keys: [key], arguments: [token] });
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new ServiceUnavailableException('Лента занята, повторите запрос');
  }

  private async randomIds(excluded: string[]): Promise<number[]> {
    const rows: { algorithm_id: number }[] = await this.repo.query(`
      SELECT algorithm_id FROM compression_algorithms
      WHERE algorithm_status = 'published'
        AND NOT (algorithm_id = ANY($1::int[]))
      ORDER BY random() LIMIT 100`, [excluded.map(Number)]);
    return rows.map(row => Number(row.algorithm_id));
  }

  // Sorted Set: member = algorithm_id; score = absolute position in the session.
  // A separate Set tracks the IDs already assigned to batches in the current cycle.
  private async makeBatch(prefix: string): Promise<void> {
    const cards = `${prefix}:cards`, seen = `${prefix}:seen`, cursor = `${prefix}:cursor`;
    const previous = await this.redis.zRangeWithScores(cards, -1, -1);
    const start = Number(previous[0]?.score ?? 0);
    const seenIds = Array.from(await this.redis.sMembers(seen), String);
    let ids = await this.randomIds(seenIds);
    let reset = false;
    if (ids.length < BATCH_SIZE && seenIds.length > 0) {
      // All available unique IDs have nearly been exhausted; start a fresh cycle.
      // In a small database a batch can contain fewer than 100 published cards.
      ids = await this.randomIds([]);
      reset = true;
    }
    if (!ids.length) throw new NotFoundException('Опубликованные алгоритмы сжатия не найдены');
    const tx = this.redis.multi().del(cards);
    if (reset) tx.del(seen);
    await tx
      .zAdd(cards, ids.map((id, i) => ({ value: String(id), score: start + i + 1 })))
      .sAdd(seen, ids.map(String))
      .set(cursor, '-1', { EX: TTL_SECONDS })
      .expire(cards, TTL_SECONDS).expire(seen, TTL_SECONDS).exec();
  }

  private async ensureBatch(prefix: string): Promise<void> {
    if (Number(await this.redis.exists([`${prefix}:cards`, `${prefix}:cursor`])) !== 2) {
      await this.makeBatch(prefix);
    }
  }

  async ensure(sessionId: string, userId?: number): Promise<void> {
    const prefix = this.prefix(sessionId, userId);
    await this.withLock(prefix, async () => {
      await this.ensureBatch(prefix);
      await this.touch(prefix);
    });
  }

  private async touch(prefix: string) {
    await this.redis.multi().expire(`${prefix}:cards`, TTL_SECONDS)
      .expire(`${prefix}:cursor`, TTL_SECONDS).expire(`${prefix}:seen`, TTL_SECONDS).exec();
  }

  async getEntry(sessionId: string, userId: number | undefined, next: boolean, currentId?: number): Promise<FeedEntry> {
    const prefix = this.prefix(sessionId, userId);
    return this.withLock(prefix, async () => {
      await this.ensureBatch(prefix);
      const cards = `${prefix}:cards`, cursor = `${prefix}:cursor`;
      let index = Number(await this.redis.get(cursor) ?? '-1');
      let size = Number(await this.redis.zCard(cards));
      if (index < 0) {
        index = 0;
        await this.redis.set(cursor, '0', { EX: TTL_SECONDS });
        const first = (await this.redis.zRangeWithScores(cards, 0, 0))[0];
        await this.touch(prefix);
        if (!first) throw new NotFoundException('Лента пуста');
        return { id: Number(first.value), position: Number(first.score), batchPosition: 1, batchSize: size };
      }
      let entry = (await this.redis.zRangeWithScores(cards, index, index))[0];
      // A catalog card opened directly does not consume a random feed card.
      // Supplying the current random card ID also makes duplicate next requests idempotent.
      if (next && (currentId === undefined || Number(entry?.value) === currentId)) {
        index++;
        if (index >= size) {
          await this.makeBatch(prefix);
          index = 0;
          size = Number(await this.redis.zCard(cards));
        }
        await this.redis.set(cursor, String(index), { EX: TTL_SECONDS });
        entry = (await this.redis.zRangeWithScores(cards, index, index))[0];
      }
      if (!entry) throw new NotFoundException('Лента пуста');
      await this.touch(prefix);
      return { id: Number(entry.value), position: Number(entry.score), batchPosition: index + 1, batchSize: size };
    });
  }
}
