import type { LLMProvider, EmbeddingProvider, ChatParams } from "./types";

const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || "http://localhost:11434";
const REQUEST_TIMEOUT_MS = 120_000;

async function postJson(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(`${OLLAMA_BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Ollama ${path} failed with ${response.status}: ${detail.slice(0, 200)}`);
  }
  return response;
}

export class OllamaLLMProvider implements LLMProvider {
  private model: string;

  constructor() {
    this.model = process.env.OLLAMA_MODEL || "llama3";
  }

  async chat(params: ChatParams): Promise<string> {
    const response = await postJson("/api/chat", {
      model: this.model,
      messages: params.messages,
      stream: false,
      options: {
        temperature: params.temperature ?? 0.3,
        num_predict: params.maxTokens ?? 2048,
      },
    });
    const data = await response.json();
    return data.message?.content ?? "";
  }

  async chatStream(params: ChatParams): Promise<ReadableStream<string>> {
    const abort = new AbortController();
    const response = await postJson(
      "/api/chat",
      {
        model: this.model,
        messages: params.messages,
        stream: true,
        options: {
          temperature: params.temperature ?? 0.3,
          num_predict: params.maxTokens ?? 2048,
        },
      },
      abort.signal
    );

    if (!response.body) throw new Error("Ollama returned an empty stream");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    // Ollama sends one JSON object per line, but a network chunk can end
    // in the middle of a line, so keep the unfinished part for next time.
    let buffer = "";

    return new ReadableStream<string>({
      async pull(controller) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          let produced = false;
          for (const line of lines) {
            if (!line.trim()) continue;
            let parsed: { message?: { content?: string }; done?: boolean; error?: string };
            try {
              parsed = JSON.parse(line);
            } catch {
              continue; // skip a malformed line
            }
            if (parsed.error) {
              controller.error(new Error(`Ollama error: ${parsed.error}`));
              return;
            }
            if (parsed.message?.content) {
              controller.enqueue(parsed.message.content);
              produced = true;
            }
            if (parsed.done) {
              controller.close();
              await reader.cancel().catch(() => {});
              return;
            }
          }
          if (produced) return;
        }
      },
      cancel() {
        abort.abort();
      },
    });
  }
}

export class OllamaEmbeddingProvider implements EmbeddingProvider {
  private model: string;
  dimensions: number;

  constructor() {
    this.model = process.env.OLLAMA_EMBEDDING_MODEL || "nomic-embed-text";
    this.dimensions = parseInt(process.env.EMBEDDING_DIMENSIONS || "768", 10);
  }

  async embed(text: string): Promise<number[]> {
    const response = await postJson("/api/embeddings", { model: this.model, prompt: text });
    const data = await response.json();
    if (!Array.isArray(data.embedding)) {
      throw new Error("Ollama returned no embedding");
    }
    return data.embedding;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    const embeddings: number[][] = [];
    for (const text of texts) {
      embeddings.push(await this.embed(text));
    }
    return embeddings;
  }
}
