import { startStampUi } from '../../src/ui/index.ts';
import { FakeStampService } from './fake-stamp-service.ts';

const PASSPHRASE = 'noraneko-preview';

async function main(): Promise<void> {
  const stampService = new FakeStampService();
  const handle = await startStampUi({
    port: 0,
    passphrase: PASSPHRASE,
    stampService,
  });

  console.log(`判子の画面プレビューを起動しました: ${handle.origin}`);
  console.log(`合言葉: ${PASSPHRASE}`);
  console.log('終了するには Ctrl-C を押してください。');

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`\n${signal} を受け取りました。サーバーを停止しています...`);
    void handle
      .close()
      .then(() => {
        console.log('停止しました。');
        process.exit(0);
      })
      .catch((err: unknown) => {
        console.error('停止中にエラーが発生しました:', err);
        process.exit(1);
      });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void main();
