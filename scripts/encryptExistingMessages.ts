import 'dotenv/config';
import { prisma } from '../lib/prisma.js';
import { encryptChatText } from '../server/utils/chatCrypto.js';

const BATCH_SIZE = 200;

async function main() {
  console.log('[ChatCrypto Migration] Starting backfill of legacy plaintext chat messages...');
  let totalEncrypted = 0;
  let lastId: string | undefined;

  while (true) {
    const batch = await prisma.chatMessage.findMany({
      where: {
        NOT: { body: { startsWith: 'enc:v1:' } },
      },
      take: BATCH_SIZE,
      ...(lastId ? { skip: 1, cursor: { id: lastId } } : {}),
      orderBy: { id: 'asc' },
      select: { id: true, body: true },
    });

    if (batch.length === 0) break;

    for (const msg of batch) {
      if (!msg.body || msg.body.startsWith('enc:v1:')) continue;
      const encryptedBody = encryptChatText(msg.body);
      await prisma.chatMessage.update({
        where: { id: msg.id },
        data: { body: encryptedBody },
      });
      totalEncrypted += 1;
    }

    lastId = batch[batch.length - 1].id;
    console.log(`[ChatCrypto Migration] Processed batch (${totalEncrypted} encrypted so far)...`);
  }

  console.log(`[ChatCrypto Migration] Done. Total encrypted messages: ${totalEncrypted}`);
}

main()
  .catch((err) => {
    console.error('[ChatCrypto Migration] Failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
