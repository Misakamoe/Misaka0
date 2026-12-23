import { createInterface } from 'node:readline';
import { parseHTML } from 'linkedom';
import { Defuddle } from 'defuddle/node';

interface WorkerRequest {
  id: number;
  html: string;
  url: string;
}

const IDLE_EXIT_MS = 10_000;
const MAX_JOBS_BEFORE_EXIT = 15;
let jobs = 0;
let idleTimer = setTimeout(() => process.exit(0), IDLE_EXIT_MS);
idleTimer.unref();

function resetIdle(): void {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => process.exit(0), IDLE_EXIT_MS);
  idleTimer.unref();
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));

function writeReply(payload: unknown): Promise<void> {
  return new Promise<void>(resolve => {
    const line = `${JSON.stringify(payload)}\n`;
    if (process.stdout.write(line)) resolve();
    else process.stdout.once('drain', resolve);
  });
}

void (async () => {
  for await (const line of rl) {
    if (!line.trim()) continue;
    resetIdle();
    let req: WorkerRequest;
    try {
      req = JSON.parse(line) as WorkerRequest;
    } catch {
      continue;
    }
    try {
      const { document } = parseHTML(req.html);
      const parsed = await Defuddle(document as unknown as Document, req.url, {
        separateMarkdown: true,
        useAsync: false,
        removeSmallImages: true,
        removeHiddenElements: true,
        removeLowScoring: true,
        standardize: true,
      });
      await writeReply({
        id: req.id,
        ok: true,
        title: parsed.title?.trim() ?? '',
        summary: parsed.description?.trim() ?? '',
        content: (parsed.contentMarkdown ?? '').trim(),
        cleanedHtml: (parsed.content ?? '').trim(),
        image: parsed.image?.trim() ?? '',
      });
    } catch {
      await writeReply({ id: req.id, ok: false });
    }
    if (++jobs >= MAX_JOBS_BEFORE_EXIT) {
      rl.close();
      process.stdout.end(() => process.exit(0));
      return;
    }
    resetIdle();
  }
})();
