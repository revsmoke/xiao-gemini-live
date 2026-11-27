import { CompanionServer } from './server.js';

const port = Number(process.env.PORT ?? 3456);
const serialPortPath = process.env.XIAO_PORT || undefined;

const server = new CompanionServer({ port, serialPortPath });

async function main() {
  const boundPort = await server.start();
  console.log(`\n🚀 XIAO ESP32S3 Sense × Gemini Live Companion running at http://127.0.0.1:${boundPort}`);
  console.log(`   Default model: gemini-3.8-live`);
  console.log(`   API key loaded: ${process.env.GEMINI_API_KEY ? 'YES' : 'NO (set GEMINI_API_KEY)'}\n`);
}

process.on('SIGINT', async () => {
  console.log('\nShutting down companion...');
  await server.stop();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  await server.stop();
  process.exit(0);
});

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
