import OpenAI from "openai";
import type { LLMProvider, EmbeddingProvider, ChatParams } from "./types";

function createClient() {
  return new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
    maxRetries: 3, // retries 429 and 5xx with backoff
    timeout: 120_000,
  });
}

export class OpenAILLMProvider implements LLMProvider {
  private client: OpenAI;
  private model: string;

  constructor() {
    this.client = createClient();
    this.model = process.env.OPENAI_MODEL || "gpt-4o";
  }

  async chat(params: ChatParams): Promise<string> {
    const response = await this.client.chat.completions.create({
      model: this.model,
      messages: params.messages,
      temperature: params.temperature ?? 0.3,
      max_tokens: params.maxTokens ?? 2048,
    });
    return response.choices[0]?.message?.content ?? "";
  }

  async chatStream(params: ChatParams): Promise<ReadableStream<string>> {
    const stream = await this.client.chat.completions.create({
      model: this.model,
      messages: params.messages,
      temperature: params.temperature ?? 0.3,
      max_tokens: params.maxTokens ?? 2048,
      stream: true,
    });

    const iterator = stream[Symbol.asyncIterator]();

    return new ReadableStream<string>({
      async pull(controller) {
        try {
          while (true) {
            const { done, value } = await iterator.next();
            if (done) {
              controller.close();
              return;
            }
            const content = value.choices[0]?.delta?.content;
            if (content) {
              controller.enqueue(content);
              return;
            }
          }
        } catch (error) {
          controller.error(error);
        }
      },
      cancel() {
        // Stop the upstream request when the client goes away.
        stream.controller.abort();
      },
    });
  }
}

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  private client: OpenAI;
  private model: string;
  dimensions: number;

  constructor() {
    this.client = createClient();
    this.model = process.env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small";
    this.dimensions = parseInt(process.env.EMBEDDING_DIMENSIONS || "768", 10);
  }

  async embed(text: string): Promise<number[]> {
    const response = await this.client.embeddings.create({
      model: this.model,
      input: text,
      dimensions: this.dimensions,
    });
    return response.data[0].embedding;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    const batchSize = 100;
    const allEmbeddings: number[][] = [];

    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      const response = await this.client.embeddings.create({
        model: this.model,
        input: batch,
        dimensions: this.dimensions,
      });
      // Keep the original order even if the API returns items out of order.
      const ordered = [...response.data].sort((a, b) => a.index - b.index);
      allEmbeddings.push(...ordered.map((d) => d.embedding));
    }

    return allEmbeddings;
  }
}
