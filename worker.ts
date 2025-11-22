// Import and export the Hono app directly
import app, { chat, VoiceAIWebSocket, UserSysDO } from './src/server/index';

export default app;
export { chat, VoiceAIWebSocket, UserSysDO };
// Debug: Force reload to fix TTS base64 audio handling
