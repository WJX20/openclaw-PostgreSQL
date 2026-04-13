/**
 * Embedding bridge — reuses OpenClaw's embedding providers via OpenAI-compatible API.
 *
 * Supports batch embedding for efficient bulk operations.
 */

import OpenAI from "openai";
import type { EmbeddingConfig } from "./config.js";

export class EmbeddingBridge {
  private client: OpenAI;

  constructor(
    private readonly config: EmbeddingConfig,
  ) {
    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
    });
  }

  get model(): string {
    return this.config.model;
  }

  get dimensions(): number | undefined {
    return this.config.dimensions;
  }

  /**
   * Embed a single text string.
   */
  async embed(text: string): Promise<number[]> {
    const params: Record<string, unknown> = {
      model: this.config.model,
      input: text,
      encoding_format: "float",
    };
    if (this.config.dimensions) {
      params.dimensions = this.config.dimensions;
    }
    const response = await this.client.embeddings.create(
      params as unknown as Parameters<typeof this.client.embeddings.create>[0],
    );
    return response.data[0].embedding;
  }

  /**
   * Embed multiple text strings in a batch.
   * Automatically chunks into sub-batches to respect API limits (max 64 per request).
   */
  async embedBatch(texts: string[], maxBatchSize = 64): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }
    // Single batch — fast path
    if (texts.length <= maxBatchSize) {
      return this.embedBatchChunk(texts);
    }
    // Split into sub-batches and flatten results
    const results: number[][] = [];
    for (let i = 0; i < texts.length; i += maxBatchSize) {
      const slice = texts.slice(i, i + maxBatchSize);
      const batch = await this.embedBatchChunk(slice);
      results.push(...batch);
    }
    return results;
  }

  private async embedBatchChunk(texts: string[]): Promise<number[][]> {
    const params: Record<string, unknown> = {
      model: this.config.model,
      input: texts,
      encoding_format: "float",
    };
    if (this.config.dimensions) {
      params.dimensions = this.config.dimensions;
    }
    const response = await this.client.embeddings.create(
      params as unknown as Parameters<typeof this.client.embeddings.create>[0],
    );
    const sorted = [...response.data].sort((a, b) => a.index - b.index);
    return sorted.map((item) => item.embedding);
  }
}
