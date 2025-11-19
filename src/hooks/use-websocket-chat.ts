import { useState, useEffect, useCallback, useRef } from 'react'

interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  timestamp: number
}

interface WebSocketChatState {
  messages: ChatMessage[]
  isConnected: boolean
  isLoading: boolean
  error: string | null
  sessionId: string | null
}

interface WebSocketChatActions {
  sendMessage: (content: string, messageId?: string) => void
  changeModel: (model: string) => void
  connect: () => void
  disconnect: () => void
  retry: () => void
}

interface UseWebSocketChatProps {
  model: string
  conversationId?: string
  enableFunctionCalling?: boolean
  autoConnect?: boolean
  userId?: string
  organizationId?: string
  agentId?: string
  enableArtifacts?: boolean
  onArtifactMetadata?: (data: { artifactId: string; metadata: any }) => void
  onArtifactDelta?: (data: { artifactId: string; delta: any }) => void
  onArtifactComplete?: (data: { artifactId: string; messageId: string; artifact: any }) => void
}

export function useWebSocketChat({
  model,
  conversationId,
  enableFunctionCalling = false,
  autoConnect = true,
  userId,
  organizationId,
  agentId,
  enableArtifacts = false,
  onArtifactMetadata,
  onArtifactDelta,
  onArtifactComplete
}: UseWebSocketChatProps): [WebSocketChatState, WebSocketChatActions] {
  const [state, setState] = useState<WebSocketChatState>({
    messages: [],
    isConnected: false,
    isLoading: false,
    error: null,
    sessionId: null
  })

  const wsRef = useRef<WebSocket | null>(null)
  const reconnectTimeoutRef = useRef<number | null>(null)
  const reconnectAttemptsRef = useRef(0)
  const maxReconnectAttempts = 3

  // Use refs for callbacks to avoid recreating connect function
  const onArtifactMetadataRef = useRef(onArtifactMetadata)
  const onArtifactDeltaRef = useRef(onArtifactDelta)
  const onArtifactCompleteRef = useRef(onArtifactComplete)

  // Update refs when callbacks change
  useEffect(() => {
    onArtifactMetadataRef.current = onArtifactMetadata
    onArtifactDeltaRef.current = onArtifactDelta
    onArtifactCompleteRef.current = onArtifactComplete
  }, [onArtifactMetadata, onArtifactDelta, onArtifactComplete])

  const connect = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN) return

    setState(prev => ({ ...prev, isLoading: true, error: null }))

    try {
      // With Cloudflare Vite plugin, always use same origin
      const wsUrl = new URL('/ws/ai-chat', window.location.origin)
      wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
      wsUrl.searchParams.set('model', model)

      const ws = new WebSocket(wsUrl.toString())
      wsRef.current = ws

      ws.onopen = () => {
        console.log('✅ WebSocket connected successfully')
        setState(prev => ({
          ...prev,
          isConnected: true,
          isLoading: false,
          error: null
        }))
        reconnectAttemptsRef.current = 0
      }

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data)
          // Only log non-stream_chunk messages to reduce noise
          if (data.type !== 'stream_chunk') {
            console.log('📨 WebSocket message:', data.type, data)
          }

          switch (data.type) {
            case 'connection':
              console.log('🔗 Connection established, sessionId:', data.sessionId)
              setState(prev => ({ ...prev, sessionId: data.sessionId }))
              break
              
            case 'stream_start':
              setState(prev => ({
                ...prev,
                messages: [...prev.messages, {
                  id: data.messageId,
                  role: 'assistant',
                  content: '',
                  timestamp: Date.now()
                }]
              }))
              break

            case 'stream_chunk':
              setState(prev => ({
                ...prev,
                messages: prev.messages.map(msg =>
                  msg.id === data.messageId
                    ? { ...msg, content: msg.content + data.content }
                    : msg
                )
              }))

              if (data.done) {
                setState(prev => ({ ...prev, isLoading: false }))
              }
              break

            case 'function_calling_start':
              setState(prev => ({ ...prev, isLoading: true }))
              break

            case 'function_calling_complete':
              setState(prev => ({
                ...prev,
                isLoading: false,
                messages: [...prev.messages, {
                  id: data.messageId,
                  role: 'assistant',
                  content: data.content,
                  timestamp: Date.now()
                }]
              }))
              break

            case 'error':
            case 'stream_error':
            case 'function_calling_error':
              setState(prev => ({
                ...prev,
                isLoading: false,
                error: data.message || data.error
              }))
              break

            case 'pong':
              // Handle ping/pong for connection health
              break

            case 'model_changed':
              // Model successfully changed
              break

            case 'artifact_metadata':
              // Artifact creation started - call callback if provided
              console.log('🎨 Artifact metadata:', data)
              if (onArtifactMetadataRef.current) {
                onArtifactMetadataRef.current({
                  artifactId: data.artifactId,
                  metadata: data.data
                })
              }
              break

            case 'artifact_delta':
              // Artifact content streaming - call callback if provided
              console.log('📝 Artifact delta:', data.artifactId)
              if (onArtifactDeltaRef.current) {
                onArtifactDeltaRef.current({
                  artifactId: data.artifactId,
                  delta: data.data
                })
              }
              break

            case 'artifact_complete':
              // Artifact generation complete - call callback if provided
              console.log('✅ Artifact complete:', data)
              if (onArtifactCompleteRef.current) {
                onArtifactCompleteRef.current({
                  artifactId: data.artifactId,
                  messageId: data.messageId,
                  artifact: data.data
                })
              }
              // Reset loading state to re-enable chat input
              setState(prev => ({ ...prev, isLoading: false }))
              break
          }
        } catch (err) {
          console.error('Failed to parse WebSocket message:', err)
        }
      }

      ws.onclose = (event) => {
        console.log('🔌 WebSocket closed', {
          code: event.code,
          reason: event.reason,
          wasClean: event.wasClean,
          reconnectAttempts: reconnectAttemptsRef.current
        })
        setState(prev => ({ ...prev, isConnected: false, isLoading: false }))

        // Auto-reconnect logic
        if (reconnectAttemptsRef.current < maxReconnectAttempts) {
          const delay = Math.pow(2, reconnectAttemptsRef.current) * 1000 // Exponential backoff
          console.log(`🔄 Reconnecting in ${delay}ms (attempt ${reconnectAttemptsRef.current + 1}/${maxReconnectAttempts})`)
          reconnectTimeoutRef.current = setTimeout(() => {
            reconnectAttemptsRef.current += 1
            connect()
          }, delay)
        } else {
          console.log('❌ Max reconnect attempts reached, giving up')
        }
      }

      ws.onerror = (error) => {
        console.error('❌ WebSocket error:', error)
        setState(prev => ({
          ...prev,
          isConnected: false,
          isLoading: false,
          error: 'WebSocket connection error'
        }))
      }

    } catch (err) {
      setState(prev => ({
        ...prev,
        isLoading: false,
        error: 'Failed to establish WebSocket connection'
      }))
    }
  }, [model])

  const disconnect = useCallback(() => {
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current)
      reconnectTimeoutRef.current = null
    }
    
    if (wsRef.current) {
      wsRef.current.close()
      wsRef.current = null
    }
    
    setState(prev => ({
      ...prev,
      isConnected: false,
      isLoading: false
    }))
  }, [])

  const sendMessage = useCallback((content: string, messageId?: string) => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      setState(prev => ({ ...prev, error: 'Not connected to WebSocket' }))
      return
    }

    const id = messageId || crypto.randomUUID()
    
    // Add user message immediately
    const userMessage: ChatMessage = {
      id: `user_${id}`,
      role: 'user',
      content,
      timestamp: Date.now()
    }

    setState(prev => ({
      ...prev,
      messages: [...prev.messages, userMessage],
      isLoading: true,
      error: null
    }))

    // Send to WebSocket with full context including conversationId
    wsRef.current.send(JSON.stringify({
      type: 'chat',
      content,
      messageId: id,
      conversationId,
      enableFunctionCalling,
      userId,
      organizationId,
      agentId,
      enableArtifacts
    }))
  }, [enableFunctionCalling, userId, organizationId, agentId, enableArtifacts, conversationId])

  const changeModel = useCallback((newModel: string) => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      setState(prev => ({ ...prev, error: 'Not connected to WebSocket' }))
      return
    }

    wsRef.current.send(JSON.stringify({
      type: 'change_model',
      model: newModel
    }))
  }, [])

  const retry = useCallback(() => {
    reconnectAttemptsRef.current = 0
    setState(prev => ({ ...prev, error: null }))
    connect()
  }, [connect])

  // Auto-connect on mount (only once)
  useEffect(() => {
    if (autoConnect) {
      connect()
    }

    // Only disconnect on true unmount, not on re-renders
    return () => {
      disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoConnect]) // Only depend on autoConnect to avoid disconnect/reconnect cycles

  // Clear messages when conversationId changes to prevent messages from persisting across conversations
  useEffect(() => {
    setState(prev => ({
      ...prev,
      messages: [],
      error: null
    }))
  }, [conversationId])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current)
      }
    }
  }, [])

  // Send periodic pings to keep connection alive
  useEffect(() => {
    if (!state.isConnected) return

    const pingInterval = setInterval(() => {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'ping' }))
      }
    }, 30000) // Ping every 30 seconds

    return () => clearInterval(pingInterval)
  }, [state.isConnected])

  return [
    state,
    {
      sendMessage,
      changeModel,
      connect,
      disconnect,
      retry
    }
  ]
}