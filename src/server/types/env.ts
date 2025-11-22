/**
 * Environment types for Cloudflare Workers
 * Defines bindings available in the Worker environment
 */

export interface Env {
  // Database
  DATABASE_URL: string;

  // Cloudflare AI binding
  AI: any;

  // KV namespaces
  SESSIONS: KVNamespace;

  // API Keys
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  XAI_API_KEY?: string;
  GOOGLE_GENERATIVE_AI_API_KEY?: string;

  // Durable Object bindings
  AGENTS: DurableObjectNamespace;
  USER_SYS_DO: DurableObjectNamespace;
  VOICE_AI_WEBSOCKET?: DurableObjectNamespace;

  // R2 bucket
  R2_ASSETS?: R2Bucket;
  R2_PUBLIC_URL?: string;

  // Auth
  AUTH_SECRET: string;
  BETTER_AUTH_URL?: string;

  // OAuth
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
}
