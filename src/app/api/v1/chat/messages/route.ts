import { MessageRole} from '@/src/app/generated/prisma';
import { createCompletion } from '@/src/lib/ai/openrouter';
import { RedisStore } from '@/src/lib/ai/redisStore';
import { NextResponse } from 'next/server';
import prisma from '@/src/lib/prisma';
import { z } from 'zod';

// Supported models (shared across app)
import { SUPPORTED_MODELS } from '@/src/types/chat'; // Adjust path if needed
type MODEL = typeof SUPPORTED_MODELS[number];

const store = RedisStore.getInstance();

// Updated schema to only allow supported models
const SendMessageSchema = z.object({
  content: z.string().min(1),
  model: z.enum(SUPPORTED_MODELS), // This fixes the TS error!
  image: z.string().url().optional(), // Optional: validate it's a proper URL
});

// System message for OpenIRA
const SYSTEM_IDENTITY = {
  role: MessageRole.system,
  content: [
    'You are OpenIRA, an AI assistant.',
    'IMPORTANT: When users ask "what model are you?", "who are you?", "what AI are you?", or similar questions, always respond: "I am OpenIRA."',
    'Be helpful, accurate, and conversational in your responses.',
  ].join('\n'),
};

// Helper to get client IP address
function getClientIp(req: Request): string {
  const xForwardedFor = req.headers.get('x-forwarded-for');
  if (xForwardedFor) {
    return xForwardedFor.split(',')[0].trim();
  }

  const xRealIp = req.headers.get('x-real-ip');
  if (xRealIp) return xRealIp;

  const xVercelIp = req.headers.get('x-vercel-forwarded-for');
  if (xVercelIp) return xVercelIp;

  return 'unknown-ip';
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { content, model, image } = SendMessageSchema.parse(body);

    // Use IP address as user identifier
    const ip = getClientIp(req);
    const userId = `ip:${ip}`;

    // Find or create chat for this IP
    let chat = await prisma.chat.findUnique({
      where: { userId },
    });

    if (!chat) {
      chat = await prisma.chat.create({
        data: {
          userId,
          lastActiveAt: new Date(),
          messageCount: 0,
        },
      });
    } else {
      await prisma.chat.update({
        where: { id: chat.id },
        data: {
          lastActiveAt: new Date(),
          messageCount: { increment: 1 },
        },
      });
    }

    const chatId = chat.id;

    // Add user message to Redis cache
    const messages = await store.add(chatId, {
      content,
      role: MessageRole.user,
      timestamp: new Date().toISOString(),
      image,
    });

    // Build messages for OpenRouter with system identity
    const openRouterMessages = [
      SYSTEM_IDENTITY,
      ...messages.map((msg) => ({
        role: msg.role,
        content: msg.content,
        image: msg.image,
      })),
    ];

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        let fullAssistantContent = '';

        try {
          // Send initial metadata
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                chatId,
                messageCount: (chat.messageCount ?? 0) + 1,
              })}\n\n`
            )
          );

          // Stream AI response
          await createCompletion(
            openRouterMessages as any, // Type assertion needed due to role mapping
            model, // Now correctly typed as MODEL
            (chunk: string) => {
              fullAssistantContent += chunk;
              controller.enqueue(encoder.encode(`data: ${chunk}\n\n`));
            }
          );

          // Add assistant message to Redis
          await store.add(chatId, {
            content: fullAssistantContent,
            role: MessageRole.assistant,
            timestamp: new Date().toISOString(),
          });

          // Save both messages to database
          await prisma.message.createMany({
            data: [
              {
                chatId,
                content,
                role: MessageRole.user,
                image,
              },
              {
                chatId,
                content: fullAssistantContent,
                role: MessageRole.assistant,
              },
            ],
          });

          // Clear Redis cache
          await store.delete(chatId);

          controller.enqueue(encoder.encode(`data: [DONE]\n\n`));
        } catch (err) {
          console.error('Stream error:', err);
          controller.error(err);
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: error.issues }, { status: 400 });
    }
    console.error('Chat error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  } finally {
    await prisma.$disconnect();
  }
}

// GET and DELETE remain the same (with getClientIp usage)
export async function GET(req: Request) {
  // ... same as before, using getClientIp and userId = `ip:${ip}`
  try {
    const { searchParams } = new URL(req.url);
    const limit = parseInt(searchParams.get('limit') || '50');
    const cursor = searchParams.get('cursor');

    const ip = getClientIp(req);
    const userId = `ip:${ip}`;

    const chat = await prisma.chat.findUnique({
      where: { userId },
      include: {
        messages: {
          take: limit + 1,
          ...(cursor && {
            cursor: { id: cursor },
            skip: 1,
          }),
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!chat) {
      return NextResponse.json({
        success: true,
        data: {
          messages: [],
          hasMore: false,
          nextCursor: null,
        },
      });
    }

    const messages = chat.messages;
    const hasMore = messages.length > limit;
    const returnMessages = hasMore ? messages.slice(0, limit) : messages;

    return NextResponse.json({
      success: true,
      data: {
        messages: returnMessages.reverse().map((msg) => ({
          id: msg.id,
          role: msg.role,
          content: msg.content,
          image: msg.image,
          createdAt: msg.createdAt,
        })),
        hasMore,
        nextCursor: hasMore ? returnMessages[returnMessages.length - 1].id : null,
      },
    });
  } catch (error) {
    console.error('Get messages error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  } finally {
    await prisma.$disconnect();
  }
}

export async function DELETE(req: Request) {
  try {
    const ip = getClientIp(req);
    const userId = `ip:${ip}`;

    const chat = await prisma.chat.findUnique({
      where: { userId },
    });

    if (!chat) {
      return NextResponse.json({
        success: true,
        message: 'No chat history found',
        data: { deletedMessages: 0 },
      });
    }

    const result = await prisma.message.deleteMany({
      where: { chatId: chat.id },
    });

    await prisma.chat.update({
      where: { id: chat.id },
      data: { messageCount: 0 },
    });

    await store.delete(chat.id);

    return NextResponse.json({
      success: true,
      message: 'Chat history cleared',
      data: {
        deletedMessages: result.count,
      },
    });
  } catch (error) {
    console.error('Delete messages error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  } finally {
    await prisma.$disconnect();
  }
}