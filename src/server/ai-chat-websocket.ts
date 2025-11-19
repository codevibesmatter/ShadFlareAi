import { DurableObject } from 'cloudflare:workers'
import { webSocketLog, aiLog } from '../lib/logger'
import { streamText, tool, streamObject } from 'ai'
import { getModel } from '@/lib/ai-providers'
import { z } from 'zod'
import { nanoid } from 'nanoid'
import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import { eq, and, desc, asc } from 'drizzle-orm'
import { memories } from '../../database/schema/memories'
import { agents } from '../../database/schema/agents'
import { knowledgeBases } from '../../database/schema/knowledge-base'
import * as authSchema from '../../database/better-auth-schema'

const wsLog = webSocketLog('src/server/ai-chat-websocket.ts')
const aiLogger = aiLog('src/server/ai-chat-websocket.ts')

// AI SDK v5 message part types
interface MessagePart {
  type: 'text' | 'tool-call' | 'tool-result'
  text?: string
  toolCallId?: string
  toolName?: string
  args?: Record<string, unknown>
  result?: unknown
}

// Message format supporting both legacy (content only) and AI SDK v5 (with parts)
interface ChatMessage {
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  parts?: MessagePart[]
}

interface ChatSession {
  id: string
  socket: WebSocket
  model: string
  messages: ChatMessage[]
}

export class AIChatWebSocket extends DurableObject {
  private sessions = new Map<WebSocket, ChatSession>()
  private activeStreams = new Map<string, boolean>() // Track active streams to allow cancellation
  private env: any

  constructor(ctx: any, env: any) {
    super(ctx, env)
    
    // Store the environment for later access
    this.env = env
    
    // Initialize SQLite tables for message history and artifacts
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        parts TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `)

    // Migration: Add parts column if it doesn't exist (for existing DOs)
    try {
      this.ctx.storage.sql.exec(`
        ALTER TABLE chat_messages ADD COLUMN parts TEXT
      `)
      wsLog.info('Added parts column to chat_messages table')
    } catch (error) {
      // Column already exists, ignore error
      wsLog.debug('parts column already exists or migration failed', { error })
    }
    
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        message_id TEXT,
        title TEXT NOT NULL,
        description TEXT,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        language TEXT,
        metadata TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `)
    
    // Restore hibernating WebSocket connections
    wsLog.info('Initializing Durable Object, restoring WebSocket sessions')
    wsLog.debug('Available environment bindings', Object.keys(env))
    wsLog.info('AI binding available', { available: !!env.AI })
    
    this.ctx.getWebSockets().forEach((ws: WebSocket) => {
      const attachment = ws.deserializeAttachment()
      if (attachment) {
        wsLog.info('Restoring session from hibernation', { sessionId: attachment.id })
        this.sessions.set(ws, {
          id: attachment.id,
          socket: ws,
          model: attachment.model,
          messages: [] // Messages loaded from SQLite on demand
        })
      }
    })
    wsLog.info('Restored WebSocket sessions', { count: this.sessions.size })
  }

  async fetch(request: Request): Promise<Response> {
    wsLog.debug('Durable Object fetch called for WebSocket upgrade')
    
    // Check if this is a WebSocket upgrade request
    const upgradeHeader = request.headers.get('Upgrade')
    if (upgradeHeader !== 'websocket') {
      return new Response('Expected Upgrade: websocket', { status: 426 })
    }

    // Create WebSocket pair
    const webSocketPair = new WebSocketPair()
    const [client, server] = Object.values(webSocketPair)

    // Generate session ID
    const sessionId = crypto.randomUUID()

    // Get model and initial parameters from URL
    const url = new URL(request.url)
    const model = url.searchParams.get('model') || 'llama-3-8b'
    
    wsLog.info('Creating session', { sessionId, model })

    // Create session and store it with server socket as key for hibernation events
    const session: ChatSession = {
      id: sessionId,
      socket: server,
      model,
      messages: []
    }

    // Store session using WebSocket as key (proper hibernation pattern)
    this.sessions.set(server, session)

    // Store minimal session metadata for hibernation restoration
    server.serializeAttachment({
      id: sessionId,
      model
    })
    
    // Accept the WebSocket connection for hibernation - this MUST be called last
    this.ctx.acceptWebSocket(server)
    wsLog.connectionState('accepted', { sessionId })

    // Send immediate connection confirmation since hibernation events may not trigger in dev
    try {
      const connectionMessage = JSON.stringify({
        type: 'connection',
        sessionId: session.id,
        model: session.model,
        message: 'Connected to AI chat'
      })
      server.send(connectionMessage)
      wsLog.info('Sent immediate connection confirmation', { sessionId })
    } catch (error) {
      wsLog.error('Error sending immediate connection confirmation', error)
    }

    return new Response(null, {
      status: 101,
      webSocket: client
    })
  }

  // Note: webSocketOpen doesn't exist in hibernation API
  // Connection messages are sent immediately in fetch() method

  // WebSocket hibernation handler for messages
  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string) {
    try {
      const data = typeof message === 'string' ? message : new TextDecoder().decode(message)
      const parsedMessage = JSON.parse(data)
      
      wsLog.messageReceived(parsedMessage.type, JSON.stringify(parsedMessage).length)
      
      // Get session directly from WebSocket key (proper hibernation pattern)
      const session = this.sessions.get(ws)
      
      if (!session) {
        wsLog.error('Session not found for WebSocket', { availableSessions: this.sessions.size })
        // Try to restore session from attachment
        const attachment = ws.deserializeAttachment()
        if (attachment) {
          wsLog.info('Restoring session from attachment', { sessionId: attachment.id })
          const restoredSession: ChatSession = {
            id: attachment.id,
            socket: ws,
            model: attachment.model,
            messages: attachment.messages || []
          }
          this.sessions.set(ws, restoredSession)
          wsLog.info('Session restored from attachment')
        } else {
          ws.send(JSON.stringify({ type: 'error', message: 'Session not found and cannot be restored' }))
          return
        }
      }
      
      const currentSession = this.sessions.get(ws)!
      wsLog.debug('Found session', { sessionId: currentSession.id, messageType: parsedMessage.type })
      
      switch (parsedMessage.type) {
        case 'chat':
          await this.handleChatMessage(currentSession, parsedMessage)
          break
        case 'ping':
          ws.send(JSON.stringify({ type: 'pong' }))
          break
        case 'change_model':
          currentSession.model = parsedMessage.model
          // Update attachment with new model
          ws.serializeAttachment({
            id: currentSession.id,
            model: parsedMessage.model,
            messages: currentSession.messages
          })
          ws.send(JSON.stringify({ 
            type: 'model_changed', 
            model: parsedMessage.model 
          }))
          break
        
        case 'get_artifacts':
          const artifacts = this.loadArtifactsFromDB(currentSession.id, parsedMessage.messageId)
          ws.send(JSON.stringify({
            type: 'artifacts_loaded',
            artifacts,
            sessionId: currentSession.id
          }))
          break
          
        case 'update_artifact':
          this.updateArtifactInDB(parsedMessage.artifactId, parsedMessage.updates)
          ws.send(JSON.stringify({
            type: 'artifact_updated',
            artifactId: parsedMessage.artifactId
          }))
          break
          
        case 'delete_artifact':
          this.deleteArtifactFromDB(parsedMessage.artifactId)
          ws.send(JSON.stringify({
            type: 'artifact_deleted',
            artifactId: parsedMessage.artifactId
          }))
          break
          
        case 'stop_generation':
          // Handle stop generation signal
          wsLog.info('Stop generation requested', { sessionId: currentSession.id })
          
          // Stop all active streams for this session
          const streamKeys = Array.from(this.activeStreams.keys())
          for (const streamKey of streamKeys) {
            if (streamKey.startsWith(currentSession.id)) {
              wsLog.info('Stopping active stream', { streamKey })
              this.activeStreams.set(streamKey, false) // Mark as stopped
            }
          }
          
          // Send acknowledgment that generation has been stopped
          ws.send(JSON.stringify({
            type: 'generation_stopped',
            timestamp: Date.now()
          }))
          break
      }
    } catch (error) {
      ws.send(JSON.stringify({
        type: 'error',
        message: 'Invalid message format'
      }))
    }
  }

  // WebSocket hibernation handler for close events
  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean) {
    wsLog.connectionState('closed', { code, reason })
    // Remove the session for this WebSocket (using WebSocket as key)
    const session = this.sessions.get(ws)
    if (session) {
      wsLog.info('Removing session', { sessionId: session.id })
      this.sessions.delete(ws)
    }
  }

  // SQLite helper methods
  private loadMessagesFromDB(sessionId: string): ChatMessage[] {
    const cursor = this.ctx.storage.sql.exec(
      'SELECT role, content, parts FROM chat_messages WHERE session_id = ? ORDER BY timestamp ASC LIMIT 50',
      sessionId
    )
    const rows = cursor.toArray() as Array<{ role: string; content: string; parts: string | null }>

    // Convert database rows to ChatMessage format
    return rows.map(row => {
      const message: ChatMessage = {
        role: row.role as 'user' | 'assistant' | 'system',
        content: row.content
      }

      // Parse parts JSON if present
      if (row.parts) {
        try {
          message.parts = JSON.parse(row.parts)
        } catch (error) {
          wsLog.error('Failed to parse message parts from database', { error })
        }
      }

      return message
    })
  }

  private async saveMessageToDB(
    sessionId: string, 
    role: string, 
    content: string, 
    parts?: MessagePart[], 
    organizationId?: string,
    userId?: string
  ) {
    // 1. Save to SQLite (local state)
    const partsJson = parts ? JSON.stringify(parts) : null
    this.ctx.storage.sql.exec(
      'INSERT INTO chat_messages (session_id, role, content, parts) VALUES (?, ?, ?, ?)',
      sessionId, role, content, partsJson
    )

    // 2. Save to Postgres (persistence)
    if (organizationId && this.env.DATABASE_URL) {
        try {
            const sqlClient = neon(this.env.DATABASE_URL)
            const db = drizzle(sqlClient, { schema: authSchema })
            
            // Map parts to toolCalls/toolResults
            let toolCalls = null
            let toolResults = null
            
            if (parts) {
                const tc = parts.filter(p => p.type === 'tool-call').map(p => ({
                    id: p.toolCallId!,
                    name: p.toolName!,
                    arguments: p.args as Record<string, unknown>
                }))
                if (tc.length > 0) toolCalls = tc
                
                const tr = parts.filter(p => p.type === 'tool-result').map(p => ({
                    toolCallId: p.toolCallId!,
                    result: p.result
                }))
                if (tr.length > 0) toolResults = tr
            }

            await db.insert(authSchema.message).values({
                id: nanoid(),
                conversationId: sessionId,
                organizationId,
                role: role as any,
                content,
                toolCalls,
                toolResults,
                createdAt: new Date()
            })
        } catch (error) {
            aiLogger.error('Failed to save message to Postgres', { error })
        }
    }
  }

  private async ensureConversationExists(conversationId: string, organizationId: string, userId: string, model: string) {
      try {
          const sqlClient = neon(this.env.DATABASE_URL)
          const db = drizzle(sqlClient, { schema: authSchema })
          
          const existing = await db.query.conversation.findFirst({
              where: and(
                  eq(authSchema.conversation.id, conversationId),
                  eq(authSchema.conversation.organizationId, organizationId)
              )
          })
          
          if (!existing) {
              await db.insert(authSchema.conversation).values({
                  id: conversationId,
                  organizationId,
                  userId,
                  title: 'New Chat', 
                  model,
                  createdAt: new Date(),
                  updatedAt: new Date()
              })
              aiLogger.info('Created new conversation in Postgres', { conversationId })
          }
      } catch (error) {
          aiLogger.error('Failed to ensure conversation exists', { error })
      }
  }

  // Artifact persistence methods
  private saveArtifactToDB(sessionId: string, messageId: string, artifact: any) {
    this.ctx.storage.sql.exec(`
      INSERT INTO artifacts (
        id, session_id, message_id, title, description, type, 
        content, language, metadata, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      artifact.id,
      sessionId,
      messageId,
      artifact.title,
      artifact.description || null,
      artifact.type,
      artifact.content,
      artifact.language || null,
      artifact.metadata ? JSON.stringify(artifact.metadata) : null,
      artifact.createdAt,
      artifact.updatedAt
    )
  }

  private loadArtifactsFromDB(sessionId: string, messageId?: string): any[] {
    let query = 'SELECT * FROM artifacts WHERE session_id = ?'
    let params: any[] = [sessionId]
    
    if (messageId) {
      query += ' AND message_id = ?'
      params.push(messageId)
    }
    
    query += ' ORDER BY created_at ASC'
    
    const cursor = this.ctx.storage.sql.exec(query, ...params)
    return cursor.toArray().map((row: any) => ({
      id: row.id,
      title: row.title,
      description: row.description,
      type: row.type,
      content: row.content,
      language: row.language,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      metadata: row.metadata ? JSON.parse(row.metadata) : undefined
    }))
  }

  private updateArtifactInDB(artifactId: string, updates: any) {
    const setClause = []
    const params = []
    
    if (updates.title) {
      setClause.push('title = ?')
      params.push(updates.title)
    }
    if (updates.description) {
      setClause.push('description = ?')
      params.push(updates.description)
    }
    if (updates.content) {
      setClause.push('content = ?')
      params.push(updates.content)
    }
    if (updates.metadata) {
      setClause.push('metadata = ?')
      params.push(JSON.stringify(updates.metadata))
    }
    
    setClause.push('updated_at = ?')
    params.push(Date.now())
    params.push(artifactId)
    
    this.ctx.storage.sql.exec(
      `UPDATE artifacts SET ${setClause.join(', ')} WHERE id = ?`,
      ...params
    )
  }

  private deleteArtifactFromDB(artifactId: string) {
    this.ctx.storage.sql.exec('DELETE FROM artifacts WHERE id = ?', artifactId)
  }

  // Helper method for querying user memories from Neon database
  private async queryMemoriesHelper(query: string, userId: string, organizationId: string): Promise<string> {
    try {
      aiLogger.info('Querying memories', { query, userId, organizationId })

      // Check if DATABASE_URL is available
      if (!this.env.DATABASE_URL) {
        aiLogger.error('DATABASE_URL not available in Durable Object environment')
        return `Error: Database connection not configured`
      }

      // Initialize database connection
      const sqlClient = neon(this.env.DATABASE_URL)
      const db = drizzle(sqlClient, { schema: { memories } })

      // Query all user memories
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

      // Filter memories by query (case-insensitive text matching on key and value)
      const queryLower = query.toLowerCase()
      const relevantMemories = userMemories.filter(mem => {
        const keyMatch = mem.key.toLowerCase().includes(queryLower)
        const valueMatch = mem.value.toLowerCase().includes(queryLower)
        return keyMatch || valueMatch
      })

      // Format results
      if (relevantMemories.length === 0) {
        return `No memories found matching "${query}".`
      }

      let result = `Found ${relevantMemories.length} relevant memories:\n\n`
      relevantMemories.forEach(mem => {
        result += `- ${mem.key}: ${mem.value}\n`
      })

      aiLogger.info('Memory query completed', { matchCount: relevantMemories.length })
      return result

    } catch (error) {
      aiLogger.error('Failed to query memories', { error })
      return `Error querying memories: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  // Helper method for performing RAG search via Cloudflare AI Search
  private async performRAGSearch(agentId: string, userQuery: string, organizationId: string): Promise<string> {
    try {
      aiLogger.info('Performing RAG search', { agentId, organizationId })

      // Check required environment bindings
      if (!this.env.DATABASE_URL) {
        aiLogger.error('DATABASE_URL not available')
        return ''
      }
      if (!this.env.AI) {
        aiLogger.warn('AI binding not available (RAG requires wrangler dev --remote)')
        return ''
      }

      // Initialize database connection
      const sqlClient = neon(this.env.DATABASE_URL)
      const db = drizzle(sqlClient, { schema: { agents, knowledgeBases } })

      // Get agent with knowledge base
      const agent = await db.query.agents.findFirst({
        where: and(
          eq(agents.id, agentId),
          eq(agents.organizationId, organizationId)
        )
      })

      if (!agent || !agent.knowledgeBaseId) {
        aiLogger.debug('Agent has no knowledge base assigned')
        return ''
      }

      aiLogger.info('Agent has knowledge base', { knowledgeBaseId: agent.knowledgeBaseId })

      // Get knowledge base metadata
      const kb = await db.query.knowledgeBases.findFirst({
        where: eq(knowledgeBases.id, agent.knowledgeBaseId)
      })

      if (!kb) {
        aiLogger.warn('Knowledge base not found', { knowledgeBaseId: agent.knowledgeBaseId })
        return ''
      }

      aiLogger.info('Searching AI Search', {
        storeId: kb.aiSearchStoreId,
        pathPrefix: kb.r2PathPrefix,
        queryPreview: userQuery.substring(0, 100)
      })

      // Query AI Search using autorag
      const result = await this.env.AI.autorag(kb.aiSearchStoreId).aiSearch({
        query: userQuery,
        max_num_results: 20, // Get more results to filter
        rewrite_query: false,
      })

      // Filter and format results
      if (!result?.data || result.data.length === 0) {
        aiLogger.info('No results from AI Search')
        return ''
      }

      aiLogger.info('AI Search results', { totalResults: result.data.length })

      // CRITICAL: Filter results by folder path for multi-tenant isolation
      const filteredResults = result.data.filter((item: any) => {
        const itemPath = item.filename || item.file_id || ''
        return itemPath.startsWith(kb.r2PathPrefix)
      })

      aiLogger.info('Filtered results', {
        filtered: filteredResults.length,
        total: result.data.length
      })

      if (filteredResults.length === 0) {
        aiLogger.warn('No relevant context in KB folder after filtering')
        return ''
      }

      // Format context from top 5 results
      let knowledgeBaseContext = '\n\n═══ KNOWLEDGE BASE CONTEXT ═══\n'
      knowledgeBaseContext += `\nRelevant information from knowledge base "${kb.name}":\n\n`

      filteredResults.slice(0, 5).forEach((item: any) => {
        let text = ''

        if (Array.isArray(item.content)) {
          // Content is array of objects with 'text' field
          text = item.content.map((chunk: any) => chunk.text || chunk).join('\n')
        } else if (typeof item.content === 'string') {
          text = item.content
        } else {
          text = JSON.stringify(item.content)
        }

        knowledgeBaseContext += `${text}\n\n`
      })

      knowledgeBaseContext += '═══════════════════════════════\n'

      aiLogger.info('RAG search complete', { contextLength: knowledgeBaseContext.length })
      return knowledgeBaseContext

    } catch (error) {
      aiLogger.error('RAG search failed', { error })
      // Don't block chat on RAG errors - return empty context
      return ''
    }
  }

  // Helper method for creating document artifacts via streamObject
  private async createDocumentArtifact(
    title: string,
    kind: 'document' | 'code' | 'html' | 'react',
    session: ChatSession,
    messageId: string
  ): Promise<{ artifactId: string; title: string; kind: string; content: string; language?: string }> {
    try {
      const artifactId = nanoid()
      aiLogger.info('Creating artifact', { artifactId, title, kind })

      // Check if required API keys are available
      if (!this.env.ANTHROPIC_API_KEY && !this.env.OPENAI_API_KEY && !this.env.XAI_API_KEY) {
        throw new Error('No AI API keys configured')
      }

      // Get AI model instance
      const aiModel = getModel({
        ANTHROPIC_API_KEY: this.env.ANTHROPIC_API_KEY,
        OPENAI_API_KEY: this.env.OPENAI_API_KEY,
        XAI_API_KEY: this.env.XAI_API_KEY,
      }, session.model)

      // Define artifact schema
      const artifactSchema = z.object({
        title: z.string().describe('Title of the artifact'),
        kind: z.enum(['document', 'text', 'code', 'html', 'react']).describe('Type of artifact'),
        content: z.string().describe('The full content of the artifact'),
        language: z.string().optional().describe('Programming language for code artifacts'),
      })

      // 1. Send artifact metadata (opens panel)
      session.socket.send(JSON.stringify({
        type: 'artifact_metadata',
        artifactId,
        messageId,
        data: { id: artifactId, title, kind }
      }))

      // 2. Generate artifact content with streamObject
      const kindPrompts: Record<string, string> = {
        document: `Generate a well-formatted document with title: "${title}". Use markdown formatting (headers with #, **bold**, *italic*). Provide complete, substantial content.`,
        code: `Generate complete, working code for: "${title}". Include comments and proper formatting.`,
        html: `Generate complete HTML with inline CSS for: "${title}". Make it interactive and visually appealing.`,
        react: `Generate a complete React component for: "${title}". Include all necessary imports and make it fully functional.`,
      }

      const { object, fullStream } = streamObject({
        model: aiModel,
        schema: artifactSchema,
        prompt: kindPrompts[kind] || `Generate a ${kind} artifact with title: "${title}". Provide the full content.`,
      })

      // 3. Stream content deltas to client
      for await (const delta of fullStream) {
        if (delta.type === 'object' && delta.object.content) {
          session.socket.send(JSON.stringify({
            type: 'artifact_delta',
            artifactId,
            messageId,
            data: delta.object.content
          }))
        }
      }

      // 4. Wait for final object
      const finalArtifact = await object

      // 5. Send completion signal
      session.socket.send(JSON.stringify({
        type: 'artifact_complete',
        artifactId,
        messageId,
        data: finalArtifact
      }))

      // 6. Save artifact to SQLite
      this.saveArtifactToDB(session.id, messageId, {
        id: artifactId,
        title: finalArtifact.title,
        description: `${kind} artifact`,
        type: kind,
        content: finalArtifact.content,
        language: finalArtifact.language,
        createdAt: Date.now(),
        updatedAt: Date.now()
      })

      aiLogger.info('Artifact creation complete', {
        artifactId,
        contentLength: finalArtifact.content?.length || 0
      })

      return {
        artifactId,
        title: finalArtifact.title,
        kind: finalArtifact.kind,
        content: finalArtifact.content,
        language: finalArtifact.language
      }

    } catch (error) {
      aiLogger.error('Artifact creation failed', { error })
      throw error
    }
  }

  // Parse artifacts from content and save to database
  private async parseAndSaveArtifacts(sessionId: string, messageId: string, content: string) {
    try {
      // Use the same parsing logic from the frontend
      const artifacts = this.parseArtifactsFromContent(content, messageId)
      
      // Save each artifact to the database
      for (const artifact of artifacts) {
        this.saveArtifactToDB(sessionId, messageId, artifact)
        aiLogger.info('Saved artifact to DB', { title: artifact.title, type: artifact.type })
      }
      
      return artifacts
    } catch (error) {
      aiLogger.error('Error parsing/saving artifacts', error)
      return []
    }
  }

  // Simplified artifact parsing logic for server-side use
  private parseArtifactsFromContent(content: string, messageId: string): any[] {
    const artifacts: any[] = []
    const codeBlocks = this.extractCodeBlocks(content)
    
    codeBlocks.forEach((block, index) => {
      const artifact = this.createArtifactFromCodeBlock(block, index, messageId)
      if (artifact) {
        artifacts.push(artifact)
      }
    })

    return artifacts
  }

  private extractCodeBlocks(content: string) {
    const blocks: { language: string; content: string; fullMatch: string }[] = []
    const regex = /```(\w+)?\s*([\s\S]*?)```/g
    let match

    while ((match = regex.exec(content)) !== null) {
      const [fullMatch, language = '', codeContent] = match
      blocks.push({
        language: language.toLowerCase(),
        content: codeContent.trim(),
        fullMatch
      })
    }

    return blocks
  }

  private createArtifactFromCodeBlock(
    block: { language: string; content: string; fullMatch: string },
    index: number,
    messageId: string
  ): any | null {
    const { language, content } = block
    
    if (!content || content.length < 10) return null

    const languageTypeMap: Record<string, string> = {
      'javascript': 'javascript',
      'js': 'javascript', 
      'typescript': 'typescript',
      'ts': 'typescript',
      'tsx': 'react-component',
      'jsx': 'react-component',
      'react': 'react-component',
      'html': 'html',
      'css': 'css',
      'json': 'json',
      'svg': 'svg',
      'xml': 'svg',
      'markdown': 'markdown',
      'md': 'markdown',
    }

    const type = languageTypeMap[language] || 'code'
    const title = this.generateArtifactTitle(type, content, index)
    const description = this.generateArtifactDescription(type, content)

    return {
      id: `${messageId}-${index}-${Date.now()}`,
      title,
      description,
      type,
      content,
      language: language || undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
  }

  private generateArtifactTitle(type: string, content: string, index: number): string {
    switch (type) {
      case 'react-component': {
        const componentMatch = content.match(/(?:function|const|class)\s+(\w+)/i)
        if (componentMatch) return `${componentMatch[1]} Component`
        return `React Component ${index + 1}`
      }
      case 'javascript':
      case 'typescript': {
        const functionMatch = content.match(/(?:function|const|let|var)\s+(\w+)/i)
        if (functionMatch) return `${functionMatch[1]} Function`
        return `${type.charAt(0).toUpperCase() + type.slice(1)} Code ${index + 1}`
      }
      case 'html': {
        const titleMatch = content.match(/<title>(.*?)<\/title>/i)
        if (titleMatch) return titleMatch[1]
        const h1Match = content.match(/<h1[^>]*>(.*?)<\/h1>/i)
        if (h1Match) return h1Match[1].replace(/<[^>]*>/g, '')
        return `HTML Document ${index + 1}`
      }
      case 'css': {
        const classMatch = content.match(/\.(\w+)\s*\{/)
        if (classMatch) return `${classMatch[1]} Styles`
        return `CSS Styles ${index + 1}`
      }
      default:
        return `Code Snippet ${index + 1}`
    }
  }

  private generateArtifactDescription(type: string, content: string): string {
    const lines = content.split('\n').length
    
    switch (type) {
      case 'react-component':
        return `React component with ${lines} lines of code`
      case 'html':
        return `HTML document with ${lines} lines`
      case 'css':
        return `CSS styles with ${lines} lines`
      case 'javascript':
      case 'typescript':
        return `${type} code with ${lines} lines`
      default:
        return `Code snippet with ${lines} lines`
    }
  }

  private async handleChatMessage(session: ChatSession, message: any) {
    try {
      // Use conversationId from message (allows switching conversations in same WebSocket session)
      const conversationId = message.conversationId || session.id

      // Load recent message history from SQLite using conversationId
      session.messages = this.loadMessagesFromDB(conversationId)

      // Add user message to history and save to SQLite with conversationId
      const userMessage = { role: 'user' as const, content: message.content }
      session.messages.push(userMessage)
      
      // Ensure conversation exists in Postgres
      if (message.organizationId && message.userId && this.env.DATABASE_URL) {
          await this.ensureConversationExists(conversationId, message.organizationId, message.userId, session.model)
      }

      await this.saveMessageToDB(conversationId, 'user', message.content, undefined, message.organizationId, message.userId)

      // Send acknowledgment
      session.socket.send(JSON.stringify({
        type: 'message_received',
        messageId: message.messageId
      }))

      // Check if function calling is enabled
      const enableFunctionCalling = message.enableFunctionCalling && 
        (session.model === 'hermes-2-pro' || session.model === 'gemini-2.5-flash-lite')

      // Use the new Agent Loop for all chats
      await this.handleAgentLoop(session, message)

    } catch (error) {
      session.socket.send(JSON.stringify({
        type: 'error',
        message: 'Failed to process chat message',
        error: error instanceof Error ? error.message : String(error)
      }))
    }
  }

  private async handleAgentLoop(session: ChatSession, message: any) {
    try {
      const conversationId = message.conversationId || session.id
      const streamKey = `${session.id}-${message.messageId}`
      this.activeStreams.set(streamKey, true)

      aiLogger.info('Starting Agent Loop', {
        sessionId: session.id,
        conversationId,
        messageId: message.messageId
      })

      // Step 1: Load context (memories + RAG)
      let systemMessage = ''
      let agentInstructions = ''

      // Load agent instructions if agentId provided
      if (message.agentId && message.organizationId) {
        const sqlClient = neon(this.env.DATABASE_URL)
        const db = drizzle(sqlClient, { schema: { agents } })

        const agent = await db.query.agents.findFirst({
          where: and(
            eq(agents.id, message.agentId),
            eq(agents.organizationId, message.organizationId)
          )
        })

        if (agent) {
          agentInstructions = agent.instructions || ''
          aiLogger.info('Loaded agent instructions', { agentId: message.agentId })
        }
      }

      // Load RAG context if agent has KB
      let knowledgeBaseContext = ''
      if (message.agentId && message.organizationId && message.content) {
        knowledgeBaseContext = await this.performRAGSearch(
          message.agentId,
          message.content,
          message.organizationId
        )
      }

      // Load user memories
      let memoryContext = ''
      if (message.userId && message.organizationId) {
        const sqlClient = neon(this.env.DATABASE_URL)
        const db = drizzle(sqlClient, { schema: { memories } })

        const userMemories = await db
          .select()
          .from(memories)
          .where(
            and(
              eq(memories.userId, message.userId),
              eq(memories.organizationId, message.organizationId)
            )
          )
          .orderBy(asc(memories.category), desc(memories.createdAt))

        if (userMemories.length > 0) {
          const categories = {
            business_info: 'Business Information',
            target_audience: 'Target Audience',
            offers: 'Offers & Services',
            current_projects: 'Current Projects',
            challenges: 'Challenges & Pain Points',
            goals: 'Goals & Objectives',
            personal_info: 'Personal Context',
          }

          let formatted = '\n\n═══ USER BUSINESS CONTEXT ═══\n'
          for (const [categoryKey, categoryLabel] of Object.entries(categories)) {
            const categoryMemories = userMemories.filter((m: any) => m.category === categoryKey)
            if (categoryMemories.length > 0) {
              formatted += `\n${categoryLabel}:\n`
              categoryMemories.forEach((mem: any) => {
                formatted += `  • ${mem.key}: ${mem.value}\n`
              })
            }
          }
          formatted += '\n═══════════════════════════════'
          memoryContext = formatted
        }
      }

      // Build system message
      systemMessage = agentInstructions + knowledgeBaseContext + memoryContext

      // Step 2: The Loop
      let step = 0
      const maxSteps = 5 // Phase 2: Allow multiple steps for tools

      while (step < maxSteps) {
        step++
        aiLogger.info(`Agent Loop Step ${step}/${maxSteps}`)

        // Get AI model
        const aiModel = getModel({
            ANTHROPIC_API_KEY: this.env.ANTHROPIC_API_KEY,
            OPENAI_API_KEY: this.env.OPENAI_API_KEY,
            XAI_API_KEY: this.env.XAI_API_KEY,
        }, session.model)

        // Define tools (Phase 2: queryMemories only)
        const tools: Record<string, any> = {}
        if (message.userId && message.organizationId && typeof message.userId === 'string' && typeof message.organizationId === 'string') {
            tools.queryMemories = tool({
                description: 'Search user memories for specific information about their business, goals, personal details, etc.',
                inputSchema: z.object({
                    query: z.string().describe('What information to search for in memories'),
                }),
                execute: async ({ query }) => {
                    return await this.queryMemoriesHelper(query, message.userId, message.organizationId)
                },
            })
        }

        // createDocument tool
        if (message.enableArtifacts) {
            tools.createDocument = tool({
                description: 'Create an interactive artifact that streams to the side panel.',
                inputSchema: z.object({
                    title: z.string().describe('Descriptive title for the artifact'),
                    kind: z.enum(['document', 'code', 'html', 'react']).describe('Artifact type'),
                }),
                execute: async ({ title, kind }) => {
                    const result = await this.createDocumentArtifact(title, kind, session, message.messageId)
                    return `Created artifact: ${title}`
                },
            })
        }

        // Notify client of stream start (only on first step)
        if (step === 1) {
            session.socket.send(JSON.stringify({
                type: 'stream_start',
                messageId: message.messageId
            }))
        }

        // Convert to CoreMessage format for AI SDK
        const coreMessages = session.messages.map(msg => {
            if (msg.role === 'tool' && msg.parts) {
                return {
                    role: 'tool',
                    content: msg.parts
                }
            }
            if (msg.role === 'assistant' && msg.parts) {
                return {
                    role: 'assistant',
                    content: msg.parts
                }
            }
            return {
                role: msg.role,
                content: msg.content
            }
        })

        // Call streamText
        const result = await streamText({
            model: aiModel,
            messages: coreMessages as any,
            system: systemMessage,
            tools: Object.keys(tools).length > 0 ? tools : undefined,
            maxSteps: 1, // Force manual loop control
        })

        let fullContent = ''
        const currentToolCalls: any[] = []

        // Stream text to client and capture tool calls
        for await (const part of result.fullStream) {
            try {
                if (!this.activeStreams.get(streamKey)) break
                
                if (part.type === 'text-delta') {
                    const text = part.textDelta || ''
                    fullContent += text
                    session.socket.send(JSON.stringify({
                        type: 'stream_chunk',
                        messageId: message.messageId,
                        content: text,
                        done: false
                    }))
                } else if (part.type === 'tool-call') {
                    currentToolCalls.push(part)
                    aiLogger.info('Tool call detected', { toolName: part.toolName })
                }
            } catch (innerError) {
                aiLogger.error('Error processing stream part', { error: innerError, part })
            }
        }

        // Check cancellation
        if (!this.activeStreams.get(streamKey)) break

        // Handle Tool Calls
        if (currentToolCalls.length > 0) {
            // 1. Add assistant message with tool calls to history
            const assistantMessageParts: MessagePart[] = []
            if (fullContent) assistantMessageParts.push({ type: 'text', text: fullContent })
            
            currentToolCalls.forEach(tc => {
                assistantMessageParts.push({
                    type: 'tool-call',
                    toolCallId: tc.toolCallId,
                    toolName: tc.toolName,
                    args: tc.args
                })
            })

            await this.saveMessageToDB(conversationId, 'assistant', fullContent, assistantMessageParts, message.organizationId, message.userId)
            session.messages.push({ role: 'assistant', content: fullContent, parts: assistantMessageParts })

            // 2. Execute Tools
            const toolResults: MessagePart[] = []
            
            for (const tc of currentToolCalls) {
                if (tc.toolName === 'queryMemories') {
                    aiLogger.info('Executing queryMemories manually')
                    const result = await this.queryMemoriesHelper(tc.args.query, message.userId, message.organizationId)
                    
                    toolResults.push({
                        type: 'tool-result',
                        toolCallId: tc.toolCallId,
                        toolName: tc.toolName,
                        result: result
                    })
                } else if (tc.toolName === 'createDocument') {
                    aiLogger.info('Executing createDocument manually')
                    const result = await this.createDocumentArtifact(tc.args.title, tc.args.kind, session, message.messageId)
                    
                    toolResults.push({
                        type: 'tool-result',
                        toolCallId: tc.toolCallId,
                        toolName: tc.toolName,
                        result: `Created artifact: ${result.title}`
                    })
                }
            }

            // 3. Add tool results to history
            await this.saveMessageToDB(conversationId, 'tool', JSON.stringify(toolResults), toolResults, message.organizationId, message.userId)
            session.messages.push({
                role: 'tool',
                content: JSON.stringify(toolResults),
                parts: toolResults
            })

            // Loop continues to next step
            continue
        }

        // Handle completion (No tool calls)
        if (this.activeStreams.get(streamKey)) {
             session.socket.send(JSON.stringify({
                type: 'stream_chunk',
                messageId: message.messageId,
                content: '',
                done: true
            }))

            // Save final message
            const parts: MessagePart[] = [{ type: 'text', text: fullContent }]
            await this.saveMessageToDB(conversationId, 'assistant', fullContent, parts, message.organizationId, message.userId)
            session.messages.push({ role: 'assistant', content: fullContent, parts })
            
            return // Exit loop
        }
      }

      // If we exit the loop without returning, we reached max steps
      aiLogger.warn('Agent Loop reached max steps', { sessionId: session.id })
      session.socket.send(JSON.stringify({
        type: 'stream_error',
        messageId: message.messageId,
        error: 'Agent reached maximum steps without final response'
      }))

    } catch (error) {
        aiLogger.error('Agent Loop Error', { error })
        session.socket.send(JSON.stringify({
            type: 'stream_error',
            messageId: message.messageId,
            error: error instanceof Error ? error.message : String(error)
        }))
    } finally {
        const streamKey = `${session.id}-${message.messageId}`
        this.activeStreams.delete(streamKey)
    }
  }

  private async handleStreamingChat(session: ChatSession, message: any) {
    // ... (Legacy method, not used by Agent Loop)
  }
}
