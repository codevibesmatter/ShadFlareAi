/**
 * Agent Context Loading Utilities
 *
 * Handles loading agent configuration, user memories, and RAG context
 * Extracted from WebSocket DO implementation for reuse in Agents SDK
 */

import { neon } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import { eq, and, desc, asc } from 'drizzle-orm';
import { agents } from '../../../database/schema/agents';
import { knowledgeBases } from '../../../database/schema/knowledge-base';
import { memories } from '../../../database/schema/memories';

/**
 * Agent configuration with all necessary context
 */
export interface AgentContext {
  systemPrompt: string;
  model: string;
  agentName: string;
  agentId: string;
}

/**
 * Load agent configuration from database
 */
async function loadAgentConfig(
  agentId: string,
  organizationId: string,
  databaseUrl: string
) {
  try {
    const sqlClient = neon(databaseUrl);
    const db = drizzle(sqlClient, { schema: { agents } });

    const agent = await db.query.agents.findFirst({
      where: and(
        eq(agents.id, agentId),
        eq(agents.organizationId, organizationId)
      )
    });

    if (!agent) {
      aiLogger.warn('Agent not found', { agentId, organizationId });
      return null;
    }

    return agent;
  } catch (error) {
    aiLogger.error('Failed to load agent config', { error, agentId });
    return null;
  }
}

/**
 * Load user memories from database
 */
async function loadMemories(
  userId: string,
  organizationId: string,
  databaseUrl: string
): Promise<string> {
  try {
    const sqlClient = neon(databaseUrl);
    const db = drizzle(sqlClient, { schema: { memories } });

    const userMemories = await db
      .select()
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          eq(memories.organizationId, organizationId)
        )
      )
      .orderBy(asc(memories.category), desc(memories.createdAt))
      .limit(50); // Limit to most recent 50 memories

    if (userMemories.length === 0) {
      return '';
    }

    // Group memories by category
    const categorized: Record<string, Array<{ key: string; value: string }>> = {};

    userMemories.forEach(mem => {
      const category = mem.category || 'general';
      if (!categorized[category]) {
        categorized[category] = [];
      }
      categorized[category].push({ key: mem.key, value: mem.value });
    });

    // Format memories for system prompt
    let memoryContext = '\n\n═══ USER MEMORIES ═══\n\n';
    memoryContext += 'You have access to the following information about this user:\n\n';

    for (const [category, items] of Object.entries(categorized)) {
      memoryContext += `## ${category.toUpperCase()}\n`;
      items.forEach(({ key, value }) => {
        memoryContext += `- ${key}: ${value}\n`;
      });
      memoryContext += '\n';
    }

    memoryContext += '═══════════════════\n';

    aiLogger.info('Loaded memories', {
      count: userMemories.length,
      categories: Object.keys(categorized).length
    });

    return memoryContext;

  } catch (error) {
    aiLogger.error('Failed to load memories', { error });
    return '';
  }
}

/**
 * Perform RAG search via Cloudflare AI Search
 */
async function loadRAGContext(
  agentId: string,
  userQuery: string,
  organizationId: string,
  databaseUrl: string,
  aiBinding: any
): Promise<string> {
  try {
    aiLogger.info('Loading RAG context', { agentId, organizationId });

    // Check required bindings
    if (!aiBinding) {
      aiLogger.warn('AI binding not available (RAG requires wrangler dev --remote)');
      return '';
    }

    // Initialize database connection
    const sqlClient = neon(databaseUrl);
    const db = drizzle(sqlClient, { schema: { agents, knowledgeBases } });

    // Get agent with knowledge base
    const agent = await db.query.agents.findFirst({
      where: and(
        eq(agents.id, agentId),
        eq(agents.organizationId, organizationId)
      )
    });

    if (!agent || !agent.knowledgeBaseId) {
      aiLogger.debug('Agent has no knowledge base assigned');
      return '';
    }

    // Get knowledge base metadata
    const kb = await db.query.knowledgeBases.findFirst({
      where: eq(knowledgeBases.id, agent.knowledgeBaseId)
    });

    if (!kb) {
      aiLogger.warn('Knowledge base not found', { knowledgeBaseId: agent.knowledgeBaseId });
      return '';
    }

    aiLogger.info('Searching AI Search', {
      storeId: kb.aiSearchStoreId,
      pathPrefix: kb.r2PathPrefix
    });

    // Query AI Search using autorag
    const result = await aiBinding.autorag(kb.aiSearchStoreId).aiSearch({
      query: userQuery,
      max_num_results: 20,
      rewrite_query: false,
    });

    // Filter and format results
    if (!result?.data || result.data.length === 0) {
      aiLogger.info('No results from AI Search');
      return '';
    }

    // CRITICAL: Filter results by folder path for multi-tenant isolation
    const filteredResults = result.data.filter((item: any) => {
      const itemPath = item.filename || item.file_id || '';
      return itemPath.startsWith(kb.r2PathPrefix);
    });

    aiLogger.info('Filtered RAG results', {
      filtered: filteredResults.length,
      total: result.data.length
    });

    if (filteredResults.length === 0) {
      return '';
    }

    // Format context from top 5 results
    let knowledgeBaseContext = '\n\n═══ KNOWLEDGE BASE CONTEXT ═══\n';
    knowledgeBaseContext += `\nRelevant information from knowledge base "${kb.name}":\n\n`;

    filteredResults.slice(0, 5).forEach((item: any) => {
      let text = '';

      if (Array.isArray(item.content)) {
        text = item.content.map((chunk: any) => chunk.text || chunk).join('\n');
      } else if (typeof item.content === 'string') {
        text = item.content;
      } else {
        text = JSON.stringify(item.content);
      }

      knowledgeBaseContext += `${text}\n\n`;
    });

    knowledgeBaseContext += '═══════════════════════════════\n';

    aiLogger.info('RAG context loaded', { contextLength: knowledgeBaseContext.length });
    return knowledgeBaseContext;

  } catch (error) {
    aiLogger.error('RAG search failed', { error });
    // Don't block chat on RAG errors - return empty context
    return '';
  }
}

/**
 * Build system prompt with agent instructions, memories, and RAG context
 */
function buildSystemPrompt(
  agentInstructions: string,
  memoriesContext: string,
  ragContext: string
): string {
  let systemPrompt = agentInstructions || 'You are a helpful AI assistant.';

  // Append memories if available
  if (memoriesContext) {
    systemPrompt += memoriesContext;
    systemPrompt += '\n\nUse this information to provide personalized, context-aware responses.';
  }

  // Append RAG context if available
  if (ragContext) {
    systemPrompt += ragContext;
    systemPrompt += '\n\nUse this knowledge base information to provide accurate, specific answers.';
  }

  return systemPrompt;
}

/**
 * Main function: Load complete agent context
 *
 * This function orchestrates loading all necessary context for an agent:
 * - Agent configuration (instructions, model, name)
 * - User memories (business context, goals, etc.)
 * - RAG context (knowledge base search results)
 *
 * @param agentId - ID of the agent to load
 * @param userId - ID of the user
 * @param organizationId - ID of the organization (tenant)
 * @param userQuery - Current user message (for RAG search)
 * @param databaseUrl - Neon Postgres connection string
 * @param aiBinding - Cloudflare AI binding (for RAG)
 * @returns AgentContext with system prompt and configuration
 */
export async function loadAgentContext(
  agentId: string,
  userId: string,
  organizationId: string,
  userQuery: string,
  databaseUrl: string,
  aiBinding?: any
): Promise<AgentContext> {
  try {
    aiLogger.info('Loading agent context', { agentId, userId, organizationId });

    // Load agent configuration
    const agent = await loadAgentConfig(agentId, organizationId, databaseUrl);

    if (!agent) {
      // Return default context if agent not found
      return {
        systemPrompt: 'You are a helpful AI assistant.',
        model: 'gpt-4o',
        agentName: 'AI Assistant',
        agentId
      };
    }

    // Load memories in parallel with RAG (if available)
    const [memoriesContext, ragContext] = await Promise.all([
      loadMemories(userId, organizationId, databaseUrl),
      aiBinding
        ? loadRAGContext(agentId, userQuery, organizationId, databaseUrl, aiBinding)
        : Promise.resolve('')
    ]);

    // Build final system prompt
    const systemPrompt = buildSystemPrompt(
      agent.systemPrompt || agent.instructions || '',
      memoriesContext,
      ragContext
    );

    aiLogger.info('Agent context loaded successfully', {
      agentId,
      hasMemories: !!memoriesContext,
      hasRAG: !!ragContext,
      systemPromptLength: systemPrompt.length
    });

    return {
      systemPrompt,
      model: agent.model || 'gpt-4o',
      agentName: agent.name,
      agentId
    };

  } catch (error) {
    aiLogger.error('Failed to load agent context', { error, agentId });

    // Return minimal context on error
    return {
      systemPrompt: 'You are a helpful AI assistant.',
      model: 'gpt-4o',
      agentName: 'AI Assistant',
      agentId
    };
  }
}
