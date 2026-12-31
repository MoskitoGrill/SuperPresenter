type Parameter = string | number | null;
export type Payload = Record<string, unknown>;
export type Account = { username: string; role: 'leader' | 'desktop' | 'member' };
export type Song = { id: string; revision: number; title: string; xml: string };
export const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function requireThat(condition: unknown, status: number, message: string): asserts condition {
  if (!condition) throw new HttpError(status, message);
}

export function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export class Database {
  private readonly statements: D1PreparedStatement[] = [];
  private epoch: number | undefined;

  constructor(private readonly db: D1Database) {}

  first<T>(sql: string, ...args: Parameter[]) { return this.db.prepare(sql).bind(...args).first<T>(); }
  async all<T>(sql: string, ...args: Parameter[]) {
    return (await this.db.prepare(sql).bind(...args).all<T>()).results;
  }
  async begin() {
    const row = await this.first<{ epoch: number }>('SELECT epoch FROM worker_epoch');
    this.epoch = row!.epoch;
  }
  write(sql: string, ...args: Parameter[]) {
    if (this.epoch === undefined) throw new Error('Write requires a database batch.');
    return this.statements.push(this.db.prepare(sql).bind(...args));
  }
  async commit() {
    if (!this.statements.length) return [];
    try {
      // Abort the whole batch if another Worker committed after our reads started.
      return await this.db.batch([
        this.db.prepare('INSERT INTO worker_write_guard SELECT epoch = ? FROM worker_epoch').bind(this.epoch),
        ...this.statements,
        this.db.prepare('DELETE FROM worker_write_guard'),
        this.db.prepare('UPDATE worker_epoch SET epoch = epoch + 1'),
      ]);
    } catch (error) {
      if (String(error).includes('worker_epoch_match')) throw new HttpError(409, 'Data se mezitím změnila. Zkuste akci znovu.');
      throw error;
    }
  }
}

export const latestSong = (db: Database, id: string, revision?: number) => revision === undefined
  ? db.first<Song>('SELECT song_id AS id, revision, title, xml FROM song_revisions WHERE song_id = ? ORDER BY revision DESC LIMIT 1', id)
  : db.first<Song>('SELECT song_id AS id, revision, title, xml FROM song_revisions WHERE song_id = ? AND revision = ?', id, revision);
