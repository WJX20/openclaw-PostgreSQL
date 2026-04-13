/**
 * SummaryBridge — generates structured Markdown summaries from conversation
 * messages using an LLM via the OpenAI-compatible API.
 */

import OpenAI from "openai";
import type { EmbeddingConfig, SummaryConfig } from "./config.js";

export class SummaryBridge {
  private client: OpenAI;
  private model: string;
  private maxTokens: number;

  constructor(
    embeddingConfig: EmbeddingConfig,
    summaryConfig: SummaryConfig,
  ) {
    this.client = new OpenAI({
      apiKey: embeddingConfig.apiKey,
      baseURL: embeddingConfig.baseUrl,
    });
    this.model = summaryConfig.model;
    this.maxTokens = summaryConfig.maxTokens;
  }

  /**
   * Generate a structured Markdown summary from conversation messages.
   */
  async summarize(messages: string[]): Promise<string> {
    if (messages.length === 0) return "";

    const conversation = messages.join("\n\n");

    const response = await this.client.chat.completions.create({
      model: this.model,
      max_tokens: this.maxTokens,
      messages: [
        {
          role: "system",
          content:
            "You are a concise conversation summarizer. " +
            "Given a conversation, produce a structured Markdown summary with:\n" +
            "- A title line (## heading)\n" +
            "- Key points as a bullet list\n" +
            "- Any decisions, preferences, or important facts highlighted\n" +
            "Keep the summary focused and factual. Use the user's language. " +
            "Do not add information not present in the conversation.",
        },
        {
          role: "user",
          content: `Summarize this conversation:\n\n${conversation}`,
        },
      ],
    });

    return response.choices[0]?.message?.content?.trim() ?? "";
  }

  /**
   * Generate a 1-2 word English slug from the summary text for use as a filename.
   */
  async generateSlug(summary: string): Promise<string> {
    if (!summary) return "conversation";

    const response = await this.client.chat.completions.create({
      model: this.model,
      max_tokens: 20,
      messages: [
        {
          role: "system",
          content:
            "Generate a short filename slug (1-2 lowercase English words separated by a hyphen) " +
            "that captures the main topic. Output ONLY the slug, nothing else. " +
            "Examples: api-design, database-migration, user-auth, bug-fix",
        },
        {
          role: "user",
          content: `Generate a slug for this summary:\n\n${summary.slice(0, 500)}`,
        },
      ],
    });

    const slug = response.choices[0]?.message?.content?.trim().toLowerCase() ?? "conversation";
    // Sanitize: keep only a-z, 0-9, hyphens
    return slug.replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "") || "conversation";
  }
}
