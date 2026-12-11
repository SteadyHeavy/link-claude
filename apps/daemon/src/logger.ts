import { appendFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

export class Logger {
  private readonly path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, 'daemon.log');
    appendFileSync(this.path, '', { mode: 0o600 });
    chmodSync(this.path, 0o600);
  }

  info(message: string): void {
    this.write('INFO', message, false);
  }

  error(message: string): void {
    this.write('ERROR', message, true);
  }

  private write(level: string, message: string, stderr: boolean): void {
    const safe = message.replace(/(?:lc1|ld1|lp1)\.[A-Za-z0-9._-]+/g, '[redacted]');
    const line = `${new Date().toISOString()} ${level} ${safe}`;
    appendFileSync(this.path, `${line}\n`, { mode: 0o600 });
    (stderr ? console.error : console.log)(line);
  }
}
