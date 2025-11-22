/**
 * Agent Chat Hook using Cloudflare Agents SDK
 *
 * Replaces useWebSocketChat with Agents SDK integration
 * Provides similar interface for backward compatibility with existing UI
 */

import { useAgent } from 'agents/react';
import { useAgentChat } from 'agents/ai-react';
import type { UIMessage } from '@ai-sdk/react';
import { useCallback, useMemo } from 'react';
import { nanoid } from 'nanoid';

/**
 * Props for useAgentChatSession hook
 */
export interface UseAgentChatSessionProps {
  agentId?: string;
  userId?: string;
  organizationId?: string;
  conversationId?: string;
  model?: string;
  // Artifact callbacks (optional - for backward compatibility)
  onArtifactMetadata?: (data: { artifactId: string; metadata: any }) => void;
  onArtifactDelta?: (data: { artifactId: string; delta: any }) => void;
  onArtifactComplete?: (data: { artifactId: string; messageId: string; artifact: any }) => void;
}

/**
 * Message format adapted for our UI
 */
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  toolCalls?: any[];
  toolResults?: any[];
}

/**
 * Hook return type
 */
export interface AgentChatSession {
  // Messages
  messages: ChatMessage[];

  // Connection state
  isConnected: boolean;
  isLoading: boolean;
  isStreaming: boolean;
  error: Error | null;

  // Actions
  sendMessage: (content: string, metadata?: Record<string, unknown>) => Promise<void>;
  stop: () => void;
  confirmTool: (toolCallId: string, result: any) => void;
  clearHistory: () => void;

  // Raw SDK messages (for advanced use)
  rawMessages: UIMessage[];
}

/**
 * Agent Chat Hook
 *
 * Connects to the Chat agent via Agents SDK
 * Handles multi-tenant context, tool confirmations, and message persistence
 */
export function useAgentChatSession({
  agentId,
  userId,
  organizationId,
  conversationId,
  model = 'gpt-4o',
  onArtifactMetadata,
  onArtifactDelta,
  onArtifactComplete
}: UseAgentChatSessionProps): AgentChatSession {

  // Connect to the Chat agent
  const agent = useAgent({
    agent: 'chat',
    // Use conversationId as the unique agent name to ensure 1:1 mapping with Durable Object
    // This ensures state isolation and correct history loading
    name: conversationId || 'default',
    // Pass context in request body (mapped to query params or body by SDK)
    body: {
      agentId,
      userId,
      organizationId,
      conversationId,
      model
    }
  });

  // Use chat hook from Agents SDK
  const {
    messages: rawMessages,
    sendMessage: sdkSendMessage,
    status,
    stop,
    addToolResult,
    clearHistory,
    error
  } = useAgentChat<unknown, UIMessage<{ createdAt: string }>>({
    agent
  });

  // Convert SDK messages to our ChatMessage format
  const messages = useMemo<ChatMessage[]>(() => {
    return rawMessages.map((msg) => {
      // Extract text content from parts
      const textContent = msg.parts
        ?.filter(p => p.type === 'text')
        .map(p => (p as any).text)
        .join('\n') || '';

      // Extract tool calls
      const toolCalls = msg.parts
        ?.filter(p => p.type.startsWith('tool-'))
        .map(p => ({
          toolName: p.type.replace('tool-', ''),
          toolCallId: (p as any).toolCallId,
          input: (p as any).input,
          output: (p as any).output,
          state: (p as any).state
        })) || [];

      return {
        id: msg.id,
        role: msg.role as 'user' | 'assistant' | 'system',
        content: textContent,
        timestamp: msg.metadata?.createdAt
          ? new Date(msg.metadata.createdAt).getTime()
          : Date.now(),
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        toolResults: toolCalls.filter(tc => tc.output).map(tc => tc.output)
      };
    });
  }, [rawMessages]);

  // Send message with context
  const sendMessage = useCallback(async (
    content: string,
    metadata?: Record<string, unknown>
  ) => {
    console.log('🚀 [Frontend] sendMessage called', { content: content.substring(0, 50) });

    if (!agentId || !userId || !organizationId) {
      const error = new Error('Missing required context for sending message');
      console.error('❌ [Frontend] Missing context:', {
        agentId,
        userId,
        organizationId
      });
      throw error;
    }

    const messagePayload = {
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: content }],
      metadata: {
        agentId,
        userId,
        organizationId,
        conversationId,
        model,
        ...metadata
      }
    };

    console.log('📤 [Frontend] Sending message with metadata:', {
      agentId,
      userId,
      organizationId,
      conversationId,
      model,
      messagePreview: content.substring(0, 50)
    });

    // Send message via SDK with context in metadata
    await sdkSendMessage(messagePayload);

    console.log('✅ [Frontend] Message sent to Agents SDK');
  }, [sdkSendMessage, agentId, userId, organizationId, conversationId, model]);

  // Map status to boolean flags
  const isConnected = status !== 'disconnected';
  const isLoading = status === 'submitting' || status === 'streaming';
  const isStreaming = status === 'streaming';

  // Confirm tool execution
  const confirmTool = useCallback((toolCallId: string, result: any) => {
    addToolResult(toolCallId, result);
  }, [addToolResult]);

  return {
    messages,
    isConnected,
    isLoading,
    isStreaming,
    error: error || null,
    sendMessage,
    stop,
    confirmTool,
    clearHistory,
    rawMessages
  };
}

/**
 * Legacy hook adapter for backward compatibility
 *
 * Returns tuple format [state, actions] like the old useWebSocketChat
 */
export function useWebSocketChatAdapter(props: UseAgentChatSessionProps) {
  const session = useAgentChatSession(props);

  const state = {
    messages: session.messages,
    isConnected: session.isConnected,
    isLoading: session.isLoading,
    error: session.error?.message || null,
    sessionId: props.conversationId || null
  };

  const actions = {
    sendMessage: (content: string) => session.sendMessage(content),
    changeModel: (model: string) => {
      // Model change not directly supported - would need to reconnect
      console.warn('Model change not supported in Agents SDK - use agentId instead');
    },
    connect: () => {
      // Auto-connected via useAgent
      console.log('Auto-connected via Agents SDK');
    },
    disconnect: () => {
      session.stop();
    },
    retry: () => {
      // Retry not needed - SDK handles reconnection
      console.log('Retry handled automatically by Agents SDK');
    }
  };

  return [state, actions] as const;
}
