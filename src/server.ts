import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { prisma } from './db/client.js';
import { initPush } from './notifications/index.js';
import { initCloudinary } from './profile/index.js';
import { attachSocketServer, createPresenceHub } from './realtime/index.js';

const config = loadConfig();
const jwtSecrets = {
  accessSecret: config.JWT_ACCESS_SECRET,
  refreshSecret: config.JWT_REFRESH_SECRET,
};

// Optional: unset in an environment with no Firebase credentials configured,
// in which case push notifications are silently disabled (see notifications/push.ts).
initPush(
  config.FIREBASE_PROJECT_ID && config.FIREBASE_CLIENT_EMAIL && config.FIREBASE_PRIVATE_KEY
    ? {
        projectId: config.FIREBASE_PROJECT_ID,
        clientEmail: config.FIREBASE_CLIENT_EMAIL,
        privateKey: config.FIREBASE_PRIVATE_KEY,
      }
    : null,
);

// Optional: unset in an environment with no Cloudinary credentials configured,
// in which case custom avatar upload is disabled (preset avatars still work).
initCloudinary(
  config.CLOUDINARY_CLOUD_NAME && config.CLOUDINARY_API_KEY && config.CLOUDINARY_API_SECRET
    ? {
        cloudName: config.CLOUDINARY_CLOUD_NAME,
        apiKey: config.CLOUDINARY_API_KEY,
        apiSecret: config.CLOUDINARY_API_SECRET,
      }
    : null,
);

// Created before either buildApp or attachSocketServer - see presence.ts.
const presence = createPresenceHub();
const app = await buildApp({ prisma, jwtSecrets, presence });
let realtime: ReturnType<typeof attachSocketServer> | null = null;

async function start(): Promise<void> {
  try {
    await app.ready();
    realtime = attachSocketServer(app.server, { prisma, jwtSecrets, logger: app.log, presence });
    await app.listen({ port: config.PORT, host: '0.0.0.0' });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

async function shutdown(): Promise<void> {
  app.log.info('Shutting down...');
  realtime?.shutdown();
  await app.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

void start();
