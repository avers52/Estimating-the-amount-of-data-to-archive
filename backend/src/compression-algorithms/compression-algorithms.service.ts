import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CompressionAlgorithm, AlgorithmStatus } from './entities/compression-algorithm.entity';
import { AlgorithmLike } from './entities/algorithm-like.entity';
import { MinioService } from '../common/minio.service';
import { toAlgorithmDto, AlgorithmResponseDto, CatalogResponseDto } from './dto/algorithm-response.dto';
import { UploadedFile } from '../common/uploaded-file.interface';
import { RedisFeedService } from './redis-feed.service';
import { performance } from 'node:perf_hooks';

@Injectable()
export class CompressionAlgorithmsService {
  constructor(
    @InjectRepository(CompressionAlgorithm)
    private readonly algoRepo: Repository<CompressionAlgorithm>,
    @InjectRepository(AlgorithmLike)
    private readonly likeRepo: Repository<AlgorithmLike>,
    private readonly minioService: MinioService,
    private readonly redisFeed: RedisFeedService,
  ) {}

  // 1. Paginated catalog. The query ordering matches the partial B-tree index.
  async getCatalog(minRatio: number, page: number, limit: number, currentUserId?: number): Promise<CatalogResponseDto> {
    const started = performance.now();
    const [items, total] = await this.algoRepo.createQueryBuilder('algo')
      // Fixed literal predicate lets PostgreSQL use the partial index even with a generic plan.
      .where("algo.algorithm_status = 'published'")
      .andWhere('algo.compression_ratio >= :ratio', { ratio: minRatio })
      .orderBy('algo.compression_ratio', 'ASC')
      .addOrderBy('algo.algorithm_id', 'ASC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    const query_ms = Number((performance.now() - started).toFixed(2));
    return { items: await Promise.all(items.map(algo => this.decorate(algo, currentUserId))), total, page, limit, query_ms };
  }

  private async decorate(algo: CompressionAlgorithm, currentUserId?: number): Promise<AlgorithmResponseDto> {
    const likesCount = await this.likeRepo.count({ where: { algorithm_id: algo.algorithm_id } });
    const isLiked = currentUserId ? await this.likeRepo.exists({ where: { algorithm_id: algo.algorithm_id, user_id: currentUserId } }) : false;
    return toAlgorithmDto(algo, currentUserId ?? 0, likesCount, isLiked);
  }

  // Create the feed as soon as the application requests its initial catalog.
  async initializeFeed(sessionId: string, currentUserId?: number): Promise<void> {
    try { await this.redisFeed.ensure(sessionId, currentUserId); }
    catch (error) { if (!(error instanceof NotFoundException)) throw error; }
  }

  async getFeed(sessionId: string, currentId?: number, isNext = false, currentUserId?: number): Promise<AlgorithmResponseDto> {
    if (currentId !== undefined && !isNext) {
      const algo = await this.algoRepo.findOne({ where: { algorithm_id: currentId, algorithm_status: AlgorithmStatus.PUBLISHED } });
      if (!algo) throw new NotFoundException('Алгоритм не найден');
      return this.decorate(algo, currentUserId);
    }
    let entry = await this.redisFeed.getEntry(sessionId, currentUserId, isNext, currentId);
    // Skip records that have been deleted since the batch was built.
    for (let attempt = 0; attempt < 100; attempt++) {
      const algo = await this.algoRepo.findOne({ where: { algorithm_id: entry.id, algorithm_status: AlgorithmStatus.PUBLISHED } });
      if (algo) return { ...await this.decorate(algo, currentUserId), feed_position: entry.position, feed_batch_position: entry.batchPosition, feed_batch_size: entry.batchSize };
      entry = await this.redisFeed.getEntry(sessionId, currentUserId, true, entry.id);
    }
    throw new NotFoundException('Опубликованные алгоритмы сжатия не найдены');
  }

  // 3. GET /api/compression-algorithms/draft — получение черновика авторизованного создателя
  async getDraft(creatorId: number): Promise<AlgorithmResponseDto> {
    const draft = await this.algoRepo.findOne({
      where: {
        creator_id: creatorId,
        algorithm_status: AlgorithmStatus.DRAFT,
      },
    });

    if (!draft) {
      throw new NotFoundException('Активный черновик алгоритма не найден');
    }

    return toAlgorithmDto(draft, creatorId, 0, false);
  }

  // 4. POST /api/compression-algorithms — создание черновика с автозаполнением creator_id
  async createService(
    name: string,
    files?: { image?: UploadedFile[]; video?: UploadedFile[] },
    customUrls?: { imageUrl?: string; videoUrl?: string },
    creatorId?: number,
  ): Promise<AlgorithmResponseDto> {
    if (!name || name.trim() === '') {
      throw new BadRequestException('Поле algorithm_name обязательно для заполнения');
    }
    if (!creatorId) {
      throw new ForbiddenException('Не определен автор алгоритма');
    }

    let existingDraft = await this.algoRepo.findOne({
      where: {
        creator_id: creatorId,
        algorithm_status: AlgorithmStatus.DRAFT,
      },
    });

    let imageUrl = customUrls?.imageUrl || existingDraft?.image_url || '';
    let videoUrl = customUrls?.videoUrl || existingDraft?.video_url || '';

    if (files && files.image && files.image[0]) {
      imageUrl = await this.minioService.uploadFile(files.image[0], 'image');
    }
    if (files && files.video && files.video[0]) {
      videoUrl = await this.minioService.uploadFile(files.video[0], 'video');
    }

    if (!imageUrl) imageUrl = '/gzip_draft.png';
    if (!videoUrl) videoUrl = '/gzip_process.mp4';

    if (existingDraft) {
      existingDraft.algorithm_name = name;
      existingDraft.image_url = imageUrl;
      existingDraft.video_url = videoUrl;
      const saved = await this.algoRepo.save(existingDraft);
      return toAlgorithmDto(saved, creatorId, 0, false);
    }

    const draft = this.algoRepo.create({
      algorithm_name: name,
      creator_id: creatorId,
      algorithm_status: AlgorithmStatus.DRAFT,
      image_url: imageUrl,
      video_url: videoUrl,
    });

    const saved = await this.algoRepo.save(draft);
    return toAlgorithmDto(saved, creatorId, 0, false);
  }

  // 5. PUT /api/compression-algorithms/:id/publish — публикация с проверкой авторства
  async publishService(
    id: number,
    data: {
      description: string;
      compression_ratio: number;
      compression_speed_mbps: number;
    },
    creatorId: number,
  ): Promise<AlgorithmResponseDto> {
    const algo = await this.algoRepo.findOne({
      where: { algorithm_id: id },
    });

    if (!algo || algo.algorithm_status === AlgorithmStatus.DELETED) {
      throw new NotFoundException('Алгоритм не найден');
    }
    if (algo.creator_id !== creatorId) {
      throw new ForbiddenException('Редактировать и публиковать алгоритм может только его создатель');
    }
    if (algo.algorithm_status !== AlgorithmStatus.DRAFT) {
      throw new BadRequestException('Опубликовать можно только черновик');
    }

    algo.algorithm_description = data.description;
    algo.compression_ratio = data.compression_ratio;
    algo.compression_speed_mbps = data.compression_speed_mbps;
    algo.algorithm_status = AlgorithmStatus.PUBLISHED;
    algo.configured_at = new Date();

    const saved = await this.algoRepo.save(algo);
    return toAlgorithmDto(saved, creatorId, 0, false);
  }

  // 6. DELETE /api/compression-algorithms/:id — мягкое удаление с проверкой авторства
  async deleteService(id: number, creatorId: number): Promise<void> {
    const algo = await this.algoRepo.findOne({
      where: { algorithm_id: id },
    });

    if (!algo || algo.algorithm_status === AlgorithmStatus.DELETED) {
      throw new NotFoundException('Алгоритм не найден');
    }
    if (algo.creator_id !== creatorId) {
      throw new ForbiddenException('Удалять алгоритм может только его создатель');
    }

    algo.algorithm_status = AlgorithmStatus.DELETED;
    await this.algoRepo.save(algo);
  }

  // 7. POST /api/compression-algorithms/:id/like — оценка алгоритма авторизованным пользователем
  async setLike(algorithmId: number, isLiked: number, userId: number): Promise<void> {
    const algo = await this.algoRepo.findOne({
      where: {
        algorithm_id: algorithmId,
        algorithm_status: AlgorithmStatus.PUBLISHED,
      },
    });

    if (!algo) {
      throw new NotFoundException('Опубликованный алгоритм не найден');
    }

    const existingLike = await this.likeRepo.findOne({
      where: {
        user_id: userId,
        algorithm_id: algorithmId,
      },
    });

    if (isLiked === 1 && !existingLike) {
      const newLike = this.likeRepo.create({
        user_id: userId,
        algorithm_id: algorithmId,
      });
      await this.likeRepo.save(newLike);
    } else if (isLiked === 0 && existingLike) {
      await this.likeRepo.delete({
        user_id: userId,
        algorithm_id: algorithmId,
      });
    }
  }
}