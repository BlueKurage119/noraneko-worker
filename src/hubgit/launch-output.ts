import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

// 起動係から届く CLI の標準出力・標準エラーを、上限と権限を決めてハブ側に残す部品（Issue 33 の B）。
// 出力には鍵・トークン・合言葉が混じりうる。伏せ字は完全にはできないので、権限・量・期間でも守る。
// すべての処理は、中で例外を受け止める。保存に失敗しても、呼び出し側（起動のコールバック）へ投げない。

export const LAUNCH_OUTPUT_DIR_NAME = 'launch-output';
export const LAUNCH_OUTPUT_HEAD_BYTES = 64 * 1024;
export const LAUNCH_OUTPUT_TAIL_BYTES = 192 * 1024;
export const LAUNCH_OUTPUT_MAX_FILES = 200;
export const REDACTED = '[伏せ字]';

// 次のチャンクにまたがって続きうる末尾を持ち越すときの上限（これ以上は持ち越さない）
const MAX_HOLD = 4096;
const KEYWORDS = ['Bearer', 'sk-', 'ghp_', 'gho_', 'github_pat_'] as const;
const TAIL_TOKEN = /(?:\bBearer(?:[ \t]+\S*)?|\b(?:sk-|ghp_|gho_|github_pat_)\S*)$/;

export interface LaunchOutputOptions {
  // 保存先のフォルダー（ハブの領域の下の launch-output）
  dir: string;
  launchId: number;
  // 完全一致で伏せる文字列
  secrets: readonly string[];
  // ハブのログへ1行書く。中身は渡さない
  log: (line: string) => void;
  headBytes?: number;
  tailBytes?: number;
  maxFiles?: number;
}

// 完全一致の文字列と、型（Bearer・既知の接頭辞の語）で伏せる
export function redactExact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of [...secrets].filter((x) => x.length > 0).sort((a, b) => b.length - a.length)) {
    out = out.split(s).join(REDACTED);
  }
  return out;
}

export function redactText(text: string, secrets: readonly string[]): string {
  let out = redactExact(text, secrets);
  out = out.replace(/\bBearer[ \t]+\S+/g, `Bearer ${REDACTED}`);
  out = out.replace(/\b(?:sk-|ghp_|gho_|github_pat_)\S*/g, REDACTED);
  return out;
}

// 末尾のうち、次のチャンクと合わさって秘密になりうる部分の長さ
function heldBackLength(text: string, secrets: readonly string[]): number {
  let hold = 0;
  const prefixes = [...secrets.filter((s) => s.length > 1), ...KEYWORDS];
  for (const s of prefixes) {
    for (let k = Math.min(s.length - 1, text.length); k >= 1; k -= 1) {
      if (text.endsWith(s.slice(0, k))) {
        hold = Math.max(hold, k);
        break;
      }
    }
  }
  const m = TAIL_TOKEN.exec(text);
  if (m !== null) hold = Math.max(hold, m[0].length);
  return Math.min(hold, MAX_HOLD, text.length);
}

export class LaunchOutputWriter {
  private readonly opts: Required<Omit<LaunchOutputOptions, 'secrets' | 'log'>> & {
    secrets: readonly string[];
    log: (line: string) => void;
  };
  private readonly decoders = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
  };
  private readonly pending = { stdout: '', stderr: '' };
  private fd: number | null = null;
  private disabled = false;
  private closed = false;
  private headWritten = 0;
  private lastHeadByte = 0;
  private atLineStart = true;
  private lastStream: 'stdout' | 'stderr' | null = null;
  private tailChunks: Buffer[] = [];
  private tailTotal = 0;
  private dropped = 0;
  private readonly filePath: string;

  constructor(options: LaunchOutputOptions) {
    this.opts = {
      headBytes: LAUNCH_OUTPUT_HEAD_BYTES,
      tailBytes: LAUNCH_OUTPUT_TAIL_BYTES,
      maxFiles: LAUNCH_OUTPUT_MAX_FILES,
      ...options,
    };
    this.filePath = path.join(this.opts.dir, `${this.opts.launchId}.log`);
    try {
      mkdirSync(this.opts.dir, { recursive: true, mode: 0o700 });
      // 既にあるフォルダーの権限が緩いときだけ、0700 に締める
      if ((statSync(this.opts.dir).mode & 0o077) !== 0) chmodSync(this.opts.dir, 0o700);
      const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
      try {
        this.fd = openSync(this.filePath, flags, 0o600);
      } catch (err) {
        // 台帳を作り直すと起動 id が戻り、前の台帳の同じ名前のファイルが残りうる。古い中身と取り違えないよう、消して作り直す
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        unlinkSync(this.filePath);
        this.fd = openSync(this.filePath, flags, 0o600);
      }
    } catch (err) {
      this.fail(err);
    }
  }

  get enabled(): boolean {
    return !this.disabled && !this.closed;
  }

  // フレームの本文（base64）を1つ受ける
  write(stream: 'stdout' | 'stderr', dataB64: string): void {
    if (this.disabled || this.closed) return;
    try {
      const text = this.decoders[stream].write(Buffer.from(dataB64, 'base64'));
      this.feed(stream, text, false);
    } catch (err) {
      this.fail(err);
    }
  }

  // 残りを書き出して閉じ、古いファイルを整理する。何度呼んでもよい
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.disabled) {
      this.closeFd();
      return;
    }
    try {
      for (const stream of ['stdout', 'stderr'] as const) {
        this.feed(stream, this.decoders[stream].end(), true);
      }
      if (!this.atLineStart) {
        this.append(Buffer.from('\n', 'utf8'));
        this.atLineStart = true;
      }
      this.finishTail();
      const size = this.fd === null ? 0 : fstatSync(this.fd).size;
      this.closeFd();
      this.prune();
      this.opts.log(
        `起動 ${this.opts.launchId} の出力：${LAUNCH_OUTPUT_DIR_NAME}/${this.opts.launchId}.log、${size} バイト、省略${this.dropped > 0 ? 'あり' : 'なし'}`,
      );
    } catch (err) {
      this.fail(err);
    }
  }

  private feed(stream: 'stdout' | 'stderr', text: string, final: boolean): void {
    // 持ち越す長さを決める前に、全部そろっている完全一致の秘密を先に伏せる（秘密の末尾だけが持ち越されて、前半が出るのを防ぐ）
    const all = redactExact(this.pending[stream] + text, this.opts.secrets);
    const hold = final ? 0 : heldBackLength(all, this.opts.secrets);
    const emit = all.slice(0, all.length - hold);
    this.pending[stream] = all.slice(all.length - hold);
    if (emit.length === 0) return;
    const redacted = redactText(emit, this.opts.secrets);
    this.append(Buffer.from(this.format(stream, redacted), 'utf8'));
  }

  // 行の頭に [stdout]／[stderr] の印を付ける。同じストリームの行の途中の続きには、印を付け直さない
  private format(stream: 'stdout' | 'stderr', text: string): string {
    let out = '';
    if (this.atLineStart || this.lastStream !== stream) {
      if (!this.atLineStart) out += '\n';
      out += `[${stream}] `;
    }
    out += text.replace(/\n(?!$)/g, `\n[${stream}] `);
    this.atLineStart = text.endsWith('\n');
    this.lastStream = stream;
    return out;
  }

  private append(buf: Buffer): void {
    let rest = buf;
    if (this.headWritten < this.opts.headBytes && this.fd !== null) {
      const n = Math.min(this.opts.headBytes - this.headWritten, rest.length);
      writeAll(this.fd, rest.subarray(0, n));
      this.headWritten += n;
      if (n > 0) this.lastHeadByte = rest[n - 1] ?? 0;
      rest = rest.subarray(n);
    }
    if (rest.length === 0) return;
    this.tailChunks.push(rest);
    this.tailTotal += rest.length;
    // 先頭の塊を丸ごと捨てても上限を下回らないあいだだけ捨てる
    while (this.tailChunks.length > 1) {
      const first = this.tailChunks[0];
      if (first === undefined || this.tailTotal - first.length < this.opts.tailBytes) break;
      this.tailChunks.shift();
      this.tailTotal -= first.length;
      this.dropped += first.length;
    }
  }

  private finishTail(): void {
    if (this.fd === null) return;
    let tail = Buffer.concat(this.tailChunks);
    if (tail.length > this.opts.tailBytes) {
      const excess = tail.length - this.opts.tailBytes;
      this.dropped += excess;
      tail = tail.subarray(excess);
    }
    if (this.dropped > 0) {
      // 先頭が改行で終わっていなければ、省略の行を新しい行にする
      const needNl = this.headWritten > 0 && this.lastHeadByte !== 0x0a;
      writeAll(this.fd, Buffer.from(`${needNl ? '\n' : ''}… ${this.dropped} バイト省略 …\n`, 'utf8'));
    }
    if (tail.length > 0) writeAll(this.fd, tail);
  }

  private closeFd(): void {
    if (this.fd === null) return;
    try {
      closeSync(this.fd);
    } catch {
      // 閉じられなくても、ほかへ影響させない
    }
    this.fd = null;
  }

  // 本数の上限（新しい順に残す）。名前の数字（起動記録の id）の大きい順を新しいとみなす
  private prune(): void {
    const files = readdirSync(this.opts.dir)
      .map((name) => ({ name, m: /^(\d+)\.log$/.exec(name) }))
      .filter((x): x is { name: string; m: RegExpExecArray } => x.m !== null)
      .map((x) => ({ name: x.name, id: Number(x.m[1]) }))
      .sort((a, b) => b.id - a.id);
    for (const old of files.slice(this.opts.maxFiles)) {
      try {
        unlinkSync(path.join(this.opts.dir, old.name));
      } catch {
        // 消せないものは次の機会に回す
      }
    }
  }

  private fail(err: unknown): void {
    if (this.disabled) return;
    this.disabled = true;
    this.closeFd();
    const code =
      typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : 'error';
    try {
      this.opts.log(`起動 ${this.opts.launchId} の出力の保存に失敗しました（${code}）。以後は保存しません`);
    } catch {
      // ログに書けなくても、呼び出し側へ投げない
    }
  }
}

function writeAll(fd: number, buf: Buffer): void {
  let off = 0;
  while (off < buf.length) {
    off += writeSync(fd, buf, off, buf.length - off);
  }
}
