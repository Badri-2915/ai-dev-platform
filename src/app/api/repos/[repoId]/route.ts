import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/db/prisma";
import { startIngestion } from "@/lib/ingestion/pipeline";
import { IN_PROGRESS_STATUSES, STALE_JOB_MS, jsonError } from "@/lib/api";

export const runtime = "nodejs";

type Params = { params: Promise<{ repoId: string }> };

// GET /api/repos/[repoId] — get repo details
export async function GET(_req: NextRequest, { params }: Params) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return jsonError(401, "Unauthorized");

  const { repoId } = await params;

  const repo = await prisma.repository.findFirst({
    where: { id: repoId, userId: session.user.id },
    include: {
      _count: { select: { codeChunks: true, conversations: true } },
    },
  });

  if (!repo) return jsonError(404, "Not found");

  return NextResponse.json(repo);
}

// DELETE /api/repos/[repoId] — remove repo (chunks and chats cascade)
export async function DELETE(_req: NextRequest, { params }: Params) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) return jsonError(401, "Unauthorized");

  const { repoId } = await params;

  const { count } = await prisma.repository.deleteMany({
    where: { id: repoId, userId: session.user.id },
  });
  if (count === 0) return jsonError(404, "Not found");

  return NextResponse.json({ success: true });
}

// POST /api/repos/[repoId] — re-index repo
export async function POST(_req: NextRequest, { params }: Params) {
  const session = await getServerSession(authOptions);
  const userId = session?.user?.id;
  if (!userId) return jsonError(401, "Unauthorized");

  const { repoId } = await params;

  const repo = await prisma.repository.findFirst({
    where: { id: repoId, userId },
    select: { id: true },
  });
  if (!repo) return jsonError(404, "Not found");

  // Claim the job atomically: only one re-index may run at a time. A job
  // that has not moved for STALE_JOB_MS (e.g. the server restarted) can be
  // started again.
  const staleBefore = new Date(Date.now() - STALE_JOB_MS);
  const { count } = await prisma.repository.updateMany({
    where: {
      id: repoId,
      userId,
      OR: [
        { status: { notIn: IN_PROGRESS_STATUSES } },
        { updatedAt: { lt: staleBefore } },
      ],
    },
    data: { status: "pending", errorMessage: null },
  });
  if (count === 0) return jsonError(409, "Indexing is already in progress");

  startIngestion(repoId, userId);

  return NextResponse.json({ success: true, status: "re-indexing" });
}
