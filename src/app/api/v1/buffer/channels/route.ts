import { NextResponse } from "next/server";
import { handler, HttpError, requireApiKey } from "@/lib/apiAuth";
import { BufferApiError, listBufferChannels } from "@/lib/bufferApi";

export const runtime = "nodejs";

/** Список подключённых Buffer-каналов, доступных для единой отправки. */
export const GET = handler(async (req: Request) => {
  const workspaceId = await requireApiKey(req);
  try {
    const { organizations, channels } = await listBufferChannels(workspaceId);
    return NextResponse.json({ organizations, channels });
  } catch (error) {
    if (error instanceof BufferApiError) throw new HttpError(error.status, error.message);
    throw error;
  }
});
