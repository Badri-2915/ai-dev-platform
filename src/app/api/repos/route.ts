import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/db/prisma";
import { startIngestion, parseGitHubUrl, isValidBranchName } from "@/lib/ingestion/pipeline";
import { jsonError, readJson } from "@/lib/api";

export const runtime = "nodejs";

// GET /api/repos — list user's connected repos
export async function GET() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return jsonError(401, "Unauthorized");

  const repos = await prisma.repository.findMany({
    where: { userId: session.user.id },
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json(repos);
}

type AddRepoBody = {
  url?: unknown;
  name?: unknown;
  isPrivate?: unknown;
  branch?: unknown;
};

// POST /api/repos — add a new repo (by URL or from GitHub)
export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions);
  const userId = session?.user?.id;
  if (!userId) return jsonError(401, "Unauthorized");

  const body = await readJson<AddRepoBody>(req);
  if (!body) return jsonError(400, "Request body must be valid JSON");

  // Never trust the client's fullName: derive it from the URL, and only
  // allow https GitHub URLs (no file://, ssh or local paths).
  const parsed = typeof body.url === "string" ? parseGitHubUrl(body.url) : null;
  if (!parsed) {
    return jsonError(400, "url must be a GitHub repository URL like https://github.com/owner/repo");
  }

  const branch =
    typeof body.branch === "string" && body.branch.trim() ? body.branch.trim() : "main";
  if (!isValidBranchName(branch)) return jsonError(400, "branch name is not valid");

  const isPrivate = body.isPrivate === true;
  const name =
    typeof body.name === "string" && body.name.trim()
      ? body.name.trim().slice(0, 200)
      : parsed.fullName.split("/")[1];

  const existing = await prisma.repository.findUnique({
    where: { userId_fullName: { userId, fullName: parsed.fullName } },
    select: { id: true },
  });
  if (existing) return jsonError(409, "Repository already connected");

  const repo = await prisma.repository.create({
    data: {
      name,
      fullName: parsed.fullName,
      url: parsed.cloneUrl,
      branch,
      isPrivate,
      userId,
    },
  });

  // Indexing can take minutes, so reply now and let it run in the background.
  startIngestion(repo.id, userId);

  return NextResponse.json(repo, { status: 201 });
}
