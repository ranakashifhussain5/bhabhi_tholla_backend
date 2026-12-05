import { prisma } from './client.js';

export async function resetDb(): Promise<void> {
  await prisma.message.deleteMany();
  await prisma.gameParticipant.deleteMany();
  await prisma.report.deleteMany();
  await prisma.mute.deleteMany();
  await prisma.friendship.deleteMany();
  await prisma.game.deleteMany();
  await prisma.user.deleteMany();
}
