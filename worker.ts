// Import and export the Hono app directly
import app, { Chat, VoiceAIWebSocket, UserSysDO } from './src/server/index';

export default app;
export { Chat, VoiceAIWebSocket, UserSysDO };
// Debug: Force reload to fix TTS base64 audio handling
