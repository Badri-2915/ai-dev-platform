import { simpleGit } from "simple-git";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { prisma } from "@/lib/db/prisma";
import { getEmbeddingProvider } from "@/lib/llm";
import {
  shouldProcessFile,
  chunkFileContent,
  MAX_FILE_SIZE,
  type CodeChunkData,
} from "./chunker";

const CLONE_TIMEOUT_MS = 5 * 60 * 1000;
const EMBED_BATCH_SIZE = 50;
const INSERT_BATCH_SIZE = 100;
const MAX_EMBED_ATTEMPTS = 4;
const MAX_FILES = 20_000;

/**
 * Accepts only https GitHub repository URLs and normalises them, so we
 * never clone file://, ssh:// or local paths sent by a client.
 */
export function parseGitHubUrl(input: string): { fullName: string; cloneUrl: string } | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return null;

  const parts = url.pathname.replace(/\.git$/, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const [owner, repo] = parts;
  const valid = /^[A-Za-z0-9_.-]{1,100}$/;
  if (!valid.test(owner) || !valid.test(repo)) return null;

  return {
    fullName: `${owner}/${repo}`,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
  };
}

/** Git ref names we are willing to pass to `git clone --branch`. */
export function isValidBranchName(branch: string): boolean {
  return (
    /^[A-Za-z0-9._/-]{1,200}$/.test(branch) &&
    !branch.startsWith("-") &&
    !branch.includes("..")
  );
}

function getAllFiles(dir: string, baseDir: string, files: string[] = []): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    if (files.length >= MAX_FILES) break;
    const fullPath = path.join(dir, entry.name);
    const relativePath = path.relative(baseDir, fullPath);

    // Symlinks are skipped on purpose: they could point outside the repo.
    if (entry.isDirectory()) {
      getAllFiles(fullPath, baseDir, files);
    } else if (entry.isFile() && shouldProcessFile(relativePath)) {
      files.push(fullPath);
    }
  }

  return files;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Embeds one batch, retrying with exponential backoff on failure. */
async function embedWithRetry(texts: string[]): Promise<number[][]> {
  const provider = getEmbeddingProvider();
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_EMBED_ATTEMPTS; attempt++) {
    try {
      const embeddings = await provider.embedBatch(texts);
      if (embeddings.length !== texts.length) {
        throw new Error(
          `Embedding provider returned ${embeddings.length} vectors for ${texts.length} inputs`
        );
      }
      for (const vector of embeddings) {
        if (!Array.isArray(vector) || vector.length !== provider.dimensions) {
          throw new Error(
            `Embedding has ${vector?.length ?? 0} dimensions, expected ${provider.dimensions}. ` +
              `Check EMBEDDING_DIMENSIONS and the embedding model.`
          );
        }
      }
      return embeddings;
    } catch (error) {
      lastError = error;
      // A wrong dimension will not fix itself on retry.
      if (error instanceof Error && error.message.includes("dimensions")) break;
      if (attempt < MAX_EMBED_ATTEMPTS) {
        await sleep(500 * 2 ** (attempt - 1)); // 0.5s, 1s, 2s
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Embedding failed");
}

/** Removes the access token from any text before it is logged or stored. */
function redact(text: string, secret?: string) {
  let out = text.replace(/https:\/\/[^@\s/]+@/g, "https://***@");
  if (secret) out = out.split(secret).join("***");
  return out;
}

export async function ingestRepository(repositoryId: string, accessToken?: string) {
  const repo = await prisma.repository.findUnique({ where: { id: repositoryId } });
  if (!repo) throw new Error(`Repository ${repositoryId} not found`);

  // A fresh folder per run, so two runs can never share a directory.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codelens-"));
  const cloneDir = path.join(tmpDir, "repo");

  try {
    await prisma.repository.update({
      where: { id: repositoryId },
      data: { status: "cloning", errorMessage: null },
    });

    let cloneUrl = repo.url;
    if (accessToken && repo.isPrivate) {
      const url = new URL(cloneUrl);
      url.username = "oauth2";
      url.password = accessToken;
      cloneUrl = url.toString();
    }

    const git = simpleGit({ timeout: { block: CLONE_TIMEOUT_MS } });
    await git.clone(cloneUrl, cloneDir, [
      "--depth",
      "1",
      "--single-branch",
      "--branch",
      repo.branch,
    ]);

    await prisma.repository.update({
      where: { id: repositoryId },
      data: { status: "indexing" },
    });

    const files = getAllFiles(cloneDir, cloneDir);

    const allChunks: CodeChunkData[] = [];
    for (const filePath of files) {
      try {
        if (fs.statSync(filePath).size > MAX_FILE_SIZE) continue;
        const content = fs.readFileSync(filePath, "utf-8");
        if (content.includes("\u0000")) continue; // binary file
        const relativePath = path.relative(cloneDir, filePath);
        allChunks.push(...chunkFileContent(relativePath, content));
      } catch {
        // One unreadable file should not stop the whole repository.
      }
    }

    // Embed everything first. Old chunks stay searchable until the new
    // set is ready, and a failure here leaves the old index untouched.
    const embeddings: number[][] = [];
    for (let i = 0; i < allChunks.length; i += EMBED_BATCH_SIZE) {
      const batch = allChunks.slice(i, i + EMBED_BATCH_SIZE);
      const texts = batch.map((chunk) => `File: ${chunk.filePath}\n\n${chunk.content}`);
      embeddings.push(...(await embedWithRetry(texts)));

      // Touch the row so a long job is not mistaken for a dead one.
      await prisma.repository.update({
        where: { id: repositoryId },
        data: { status: "indexing" },
      });
    }

    // Swap the old chunks for the new ones in one transaction, inserting
    // many rows per statement instead of one row at a time.
    await prisma.$transaction(
      async (tx) => {
        await tx.codeChunk.deleteMany({ where: { repositoryId } });

        for (let i = 0; i < allChunks.length; i += INSERT_BATCH_SIZE) {
          const batch = allChunks.slice(i, i + INSERT_BATCH_SIZE);
          const vectors = embeddings.slice(i, i + INSERT_BATCH_SIZE);

          await tx.$executeRawUnsafe(
            `INSERT INTO "CodeChunk" (id, "filePath", content, "startLine", "endLine", language, embedding, "repositoryId", "createdAt")
             SELECT gen_random_uuid()::text, t.f, t.c, t.s, t.e, t.l, t.v::vector, $7, NOW()
             FROM unnest($1::text[], $2::text[], $3::int[], $4::int[], $5::text[], $6::text[])
               AS t(f, c, s, e, l, v)`,
            batch.map((c) => c.filePath),
            batch.map((c) => c.content),
            batch.map((c) => c.startLine),
            batch.map((c) => c.endLine),
            batch.map((c) => c.language),
            vectors.map((v) => `[${v.join(",")}]`),
            repositoryId
          );
        }

        await tx.repository.update({
          where: { id: repositoryId },
          data: {
            status: "ready",
            errorMessage: null,
            fileCount: files.length,
            chunkCount: allChunks.length,
          },
        });
      },
      { maxWait: 10_000, timeout: 5 * 60 * 1000 }
    );
  } catch (error) {
    const raw = error instanceof Error ? error.message : "Unknown error";
    const message = redact(raw, accessToken).slice(0, 1000);
    await prisma.repository
      .update({
        where: { id: repositoryId },
        data: { status: "error", errorMessage: message },
      })
      .catch(() => {});
    throw new Error(message);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Starts ingestion in the background (fire-and-forget) and looks up the
 * user's GitHub token for private repositories. Errors are recorded on the
 * repository row by ingestRepository and logged here without the token.
 */
export function startIngestion(repositoryId: string, userId: string) {
  void (async () => {
    const account = await prisma.account.findFirst({
      where: { userId, provider: "github" },
      select: { access_token: true },
    });
    await ingestRepository(repositoryId, account?.access_token ?? undefined);
  })().catch((err) => {
    console.error(
      `[ingestion] repository ${repositoryId} failed:`,
      err instanceof Error ? err.message : err
    );
  });
}
