
import { MessageRole} from '@/src/app/generated/prisma';
import prisma from '@/src/lib/prisma';
import Redis from 'ioredis';

const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379'); 
const CACHE_TTL = 5 * 60; // 5 minutes in seconds

interface Message {
  id?: string;
  content: string;
  role: MessageRole;
  timestamp: string;
  image?: string;
}

export class RedisStore {
  private static instance: RedisStore;

  static getInstance() {
    if (!RedisStore.instance) {
      RedisStore.instance = new RedisStore();
      console.log('[RedisStore] Instance created');
    }
    return RedisStore.instance;
  }

  async add(chatId: string, message: Message): Promise<Message[]> {
    const key = `chat:${chatId}`;
    console.log(`[RedisStore] Adding message to chat: ${chatId}, role: ${message.role}, hasImage: ${!!message.image}`);
    
    // Get existing messages from cache
    const cached = await redis.get(key);
    let messages: Message[] = [];
    
    if (cached) {
      messages = JSON.parse(cached);
      console.log(`[RedisStore] Found ${messages.length} existing messages in cache`);
    } else {
      // If no cache, load from DB (last N messages for context)
      console.log(`[RedisStore] No cache found. Loading from database for chat ${chatId}`);
      const dbMessages = await prisma.message.findMany({
        where: { chatId },
        orderBy: { createdAt: 'desc' },
        take: 20, // Load last 20 messages for context
      });
      
      messages = dbMessages
        .reverse() // Restore chronological order
        .map((m) => ({
          id: m.id,
          content: m.content,
          role: m.role,
          timestamp: m.createdAt.toISOString(),
          image: m.image || undefined,
        }));
      console.log(`[RedisStore] Loaded ${messages.length} messages from database`);
    }
    
    // Add new message
    messages.push(message);
    console.log(`[RedisStore] Message added. New count: ${messages.length}`);
    
    // Store back in Redis with TTL
    await redis.setex(key, CACHE_TTL, JSON.stringify(messages));
    console.log(`[RedisStore] Messages cached in Redis for ${chatId} with TTL: ${CACHE_TTL}s`);
    
    return messages;
  }

  async get(chatId: string): Promise<Message[]> {
    const key = `chat:${chatId}`;
    console.log(`[RedisStore] Retrieving messages for chat: ${chatId}`);
    
    // Try to get from Redis first
    const cached = await redis.get(key);
    
    if (cached) {
      console.log(`[RedisStore] Messages found in Redis cache for ${chatId}`);
      // Extend TTL on access
      await redis.expire(key, CACHE_TTL);
      console.log(`[RedisStore] TTL extended for ${chatId}`);
      const messages = JSON.parse(cached);
      console.log(`[RedisStore] Returning ${messages.length} cached messages`);
      return messages;
    }
    
    // Not in Redis, load from database (last N messages)
    console.log(`[RedisStore] No cache found. Loading chat ${chatId} from database`);
    const dbMessages = await prisma.message.findMany({
      where: { chatId },
      orderBy: { createdAt: 'desc' },
      take: 20, // Load last 20 messages for context
    });
    console.log(`[RedisStore] Loaded ${dbMessages.length} messages from database for ${chatId}`);
    
    const messages: Message[] = dbMessages
      .reverse() // Restore chronological order
      .map((m) => ({
        id: m.id,
        content: m.content,
        role: m.role,
        timestamp: m.createdAt.toISOString(),
        image: m.image || undefined,
      }));
    
    // Cache in Redis
    if (messages.length > 0) {
      await redis.setex(key, CACHE_TTL, JSON.stringify(messages));
      console.log(`[RedisStore] ${messages.length} messages cached in Redis for ${chatId}`);
    }
    
    return messages;
  }

  async delete(chatId: string): Promise<void> {
    const key = `chat:${chatId}`;
    console.log(`[RedisStore] Deleting cache for chat: ${chatId}`);
    
    const result = await redis.del(key);
    
    if (result === 1) {
      console.log(`[RedisStore] Successfully deleted cache for ${chatId}`);
    } else {
      console.log(`[RedisStore] No cache found to delete for ${chatId}`);
    }
  }

  async clearCache(chatId: string): Promise<void> {
    const key = `chat:${chatId}`;
    await redis.del(key);
    console.log(`[RedisStore] Cache cleared for ${chatId}`);
  }
}