/**
 * Chat Agent implementation using Cloudflare Agents SDK
 *
 * Adapted from cloudflare/agents-starter with:
 * - Multi-tenant support (organizationId, userId)
 * - Neon Postgres persistence
 * - Custom tools (queryMemories, createDocument)
 * - Agent context loading (memories, RAG, instructions)
 */

import { AIChatAgent } from 'agents/ai-chat-agent';
import type { StreamTextOnFinishCallback, ToolSet } from 'ai';
import {
  streamText,
  stepCountIs,
  createUIMessageStream,
  convertToModelMessages,
  createUIMessageStreamResponse
} from 'ai';
import { openai } from '@ai-sdk/openai';
import { processToolCalls, cleanupMessages } from '../lib/agent-utils';
import { tools, executions } from '../lib/agent-tools';
import { loadAgentContext } from '../lib/agent-context';
import { neon } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import { eq } from 'drizzle-orm';
import { conversations as conversation } from '../../../database/schema/conversations';
import { messages as message } from '../../../database/schema/messages';
import type { Env } from '../types/env';

/**
 * Chat Agent class
 * Handles real-time AI chat interactions with multi-tenant support
 */
export class Chat extends AIChatAgent<Env> {
  // Store user context for the session
  private userId?: string;
  private organizationId?: string;
  private agentId?: string;
  private conversationId?: string;

  /**
   * Helper methods to get user context
   * Used by tools via getCurrentAgent()
   */
  getUserId() {
    return this.userId;
  }

  getOrganizationId() {
    return this.organizationId;
  }

  /**
   * Handles incoming chat messages and manages the response stream
   */
  async onChatMessage(
    onFinish: StreamTextOnFinishCallback<ToolSet>,
    _options?: { abortSignal?: AbortSignal }
  ) {
    try {
      // Extract context from initial message metadata
      // This is passed from the frontend when opening a conversation
      const initialMessage = this.messages[0];
      if (initialMessage?.metadata) {
        this.userId = (initialMessage.metadata as any).userId;
        this.organizationId = (initialMessage.metadata as any).organizationId;
        this.agentId = (initialMessage.metadata as any).agentId;
        this.conversationId = (initialMessage.metadata as any).conversationId;
      }

      console.log('💬 Chat message received', {
        userId: this.userId,
        organizationId: this.organizationId,
        agentId: this.agentId,
        messageCount: this.messages.length
      });

      // Validate required context
      if (!this.userId || !this.organizationId || !this.agentId) {
        throw new Error('Missing required context: userId, organizationId, or agentId');
      }

      // Get the last user message for RAG search
      const lastUserMessage = this.messages
        .filter(m => m.role === 'user')
        .slice(-1)[0];
      const userQuery = lastUserMessage?.parts
        ?.find(p => p.type === 'text')
        ?.text || '';

      // Load agent context (instructions, memories, RAG)
      const agentContext = await loadAgentContext(
        this.agentId,
        this.userId,
        this.organizationId,
        userQuery,
        this.env.DATABASE_URL,
        this.env.AI
      );

      console.log('Agent context loaded', {
        model: agentContext.model,
        agentName: agentContext.agentName,
        promptLength: agentContext.systemPrompt.length
      });

      // Collect all tools (including MCP if configured)
      const allTools = {
        ...tools,
        ...this.mcp.getAITools()
      };

      // Create UI message stream
      const stream = createUIMessageStream({
        execute: async ({ writer }) => {
          // Clean up incomplete tool calls to prevent API errors
          const cleanedMessages = cleanupMessages(this.messages);

          // Process any pending tool calls from previous messages
          // This handles human-in-the-loop confirmations for tools
          const processedMessages = await processToolCalls({
            messages: cleanedMessages,
            dataStream: writer,
            tools: allTools,
            executions
          });

          // Configure AI model
          const model = openai(agentContext.model);

          // Stream text with tools
          const result = streamText({
            system: agentContext.systemPrompt,
            messages: convertToModelMessages(processedMessages),
            model,
            tools: allTools,
            // Type boundary: streamText expects specific tool types, but base class uses ToolSet
            // This is safe because our tools satisfy ToolSet interface
            onFinish: onFinish as unknown as StreamTextOnFinishCallback<
              typeof allTools
            >,
            stopWhen: stepCountIs(10) // Max 10 agent loop steps
          });

          // Merge the AI stream into the UI writer
          writer.merge(result.toUIMessageStream());
        }
      });

      // Save conversation to database on finish
      // This happens after all tool executions complete
      const wrappedOnFinish: StreamTextOnFinishCallback<ToolSet> = async (event) => {
        try {
          await this.saveConversationToDatabase(event);
        } catch (error) {
          console.error('Failed to save conversation', { error });
        }

        // Call original onFinish
        if (onFinish) {
          await (onFinish as any)(event);
        }
      };

      return createUIMessageStreamResponse({ stream });

    } catch (error) {
      console.error('Chat message handler failed', { error });
      throw error;
    }
  }

  /**
   * Save conversation and messages to Neon Postgres
   */
  private async saveConversationToDatabase(event: any) {
    try {
      if (!this.userId || !this.organizationId || !this.agentId) {
        console.warn('Cannot save: missing context');
        return;
      }

      console.log('Saving conversation to database', {
        conversationId: this.conversationId,
        messageCount: this.messages.length
      });

      // Initialize database connection
      const sqlClient = neon(this.env.DATABASE_URL);
      const db = drizzle(sqlClient, { schema: { conversation, message } });

      // Create or update conversation
      let convId = this.conversationId;

      if (!convId) {
        // Create new conversation
        const [newConv] = await db.insert(conversation).values({
          userId: this.userId,
          organizationId: this.organizationId,
          toolId: this.agentId, // Store agentId as toolId for backward compatibility
          metadata: { agentId: this.agentId }, // Also store in metadata
          title: 'New conversation',
          createdAt: new Date(),
          updatedAt: new Date()
        }).returning();

        convId = newConv.id;
        this.conversationId = convId;

        console.log('Created new conversation', { conversationId: convId });
      } else {
        // Update existing conversation timestamp
        await db
          .update(conversation)
          .set({ updatedAt: new Date() })
          .where(eq(conversation.id, convId));
      }

      // Save all messages
      // Note: In a production system, you'd want to track which messages are new
      // For now, we'll just ensure all messages are saved (idempotent)
      for (const msg of this.messages) {
        // Extract text content
        const textContent = msg.parts
          ?.filter(p => p.type === 'text')
          .map(p => (p as any).text)
          .join('\n') || '';

        // Extract tool calls and results
        const toolCalls = msg.parts
          ?.filter(p => p.type.startsWith('tool-'))
          .map(p => ({
            toolName: p.type.replace('tool-', ''),
            toolCallId: (p as any).toolCallId,
            input: (p as any).input,
            output: (p as any).output
          })) || [];

        // Save message (upsert by id)
        await db.insert(message).values({
          id: msg.id,
          conversationId: convId!,
          organizationId: this.organizationId,
          content: textContent,
          role: msg.role,
          toolCalls: toolCalls.length > 0 ? JSON.stringify(toolCalls) : null,
          createdAt: msg.metadata?.createdAt
            ? new Date(msg.metadata.createdAt as any)
            : new Date()
        }).onConflictDoUpdate({
          target: message.id,
          set: {
            content: textContent,
            toolCalls: toolCalls.length > 0 ? JSON.stringify(toolCalls) : null
          }
        });
      }

      console.log('Conversation saved successfully', {
        conversationId: convId,
        messagesSaved: this.messages.length
      });

    } catch (error) {
      console.error('Failed to save conversation to database', { error });
      // Don't throw - we don't want to break the chat stream
    }
  }

  /**
   * Execute scheduled task (optional feature)
   * This is called when a scheduled task runs
   */
  async executeTask(description: string, _task: any) {
    try {
      console.log('Executing scheduled task', { description });

      // Add task execution message to conversation
      await this.saveMessages([
        ...this.messages,
        {
          id: `task-${Date.now()}`,
          role: "user",
          parts: [
            {
              type: "text",
              text: `Running scheduled task: ${description}`
            }
          ],
          metadata: {
            createdAt: new Date()
          }
        }
      ]);

      console.log('Scheduled task executed', { description });
    } catch (error) {
      console.error('Failed to execute scheduled task', { error });
    }
  }
}
