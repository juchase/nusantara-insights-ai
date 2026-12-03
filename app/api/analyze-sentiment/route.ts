import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "../auth/[...nextauth]/route";
import {
  analyzeSentimentInternally,
  SentimentInputError,
  validateSentimentText,
} from "@/lib/internal-sentiment-client.mjs";

export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  let text: string;
  try {
    text = validateSentimentText(
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>).text
        : undefined,
    );
  } catch (error) {
    if (error instanceof SentimentInputError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    return NextResponse.json({ error: "Invalid sentiment input." }, { status: 400 });
  }

  try {
    const result = await analyzeSentimentInternally({
      serviceUrl: process.env.AI_SERVICE_URL || process.env.NEXT_PUBLIC_API_BASE_URL || "http://127.0.0.1:8000",
      secret: process.env.INTERNAL_API_SECRET,
      text,
    });

    if (result.status !== "analyzed") {
      console.warn("Sentiment service request unavailable", {
        service: "fastapi-sentiment",
        category: result.reason,
        upstreamStatus: result.upstreamStatus ?? null,
      });
      const status = result.reason === "missing_secret" || result.reason === "unsafe_service_url" ? 503 : 502;
      return NextResponse.json({ error: "Analisis sentimen tidak tersedia." }, { status });
    }

    return NextResponse.json({ sentiment: result.sentiment });
  } catch {
    console.warn("Sentiment proxy failed", {
      service: "fastapi-sentiment",
      category: "proxy_error",
    });
    return NextResponse.json({ error: "AI service tidak dapat dihubungi." }, { status: 502 });
  }
}
