/** The part of a Postgres client we use, so tests can run on an embedded Postgres. */
export interface Db {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  exec(text: string): Promise<unknown>;
}

export interface Link {
  id: string;
  code: string;
  url: string;
  createdAt: Date;
  expiresAt: Date | null;
}

export interface Target {
  url: string;
  /** Milliseconds since the epoch, or null when the link never expires. */
  expiresAt: number | null;
}

const toLink = (row: any): Link => ({
  id: String(row.id),
  code: row.code,
  url: row.url,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

export class Store {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /** Safe to run from several replicas at once: the lock makes them take turns. */
  async migrate(): Promise<void> {
    await this.db.exec(`
      begin;
      select pg_advisory_xact_lock(727001);
      create table if not exists links (
        id bigint generated always as identity primary key,
        code text not null unique,
        url text not null,
        created_at timestamptz not null default now(),
        expires_at timestamptz,
        deleted_at timestamptz
      );
      create table if not exists clicks (
        code text not null references links (code),
        day date not null,
        count bigint not null,
        primary key (code, day)
      );
      -- Links made without an alias or expiry. At most one is live for each url, so sharing it again reuses it.
      alter table links add column if not exists reusable boolean not null default false;
      create unique index if not exists links_reusable_url on links (url) where reusable and deleted_at is null;
      commit;
    `);
  }

  /** Throws when Postgres cannot answer. */
  async ping(): Promise<void> {
    await this.db.query("select 1");
  }

  /**
   * Returns null when the code is taken, or when a reusable link for the url already exists.
   * Deleted codes stay taken, so an old link can never be repointed.
   */
  async insert(code: string, url: string, expiresAt: Date | null, reusable: boolean): Promise<Link | null> {
    const { rows } = await this.db.query(
      `insert into links (code, url, expires_at, reusable) values ($1, $2, $3, $4)
       on conflict do nothing
       returning id, code, url, created_at, expires_at`,
      [code, url, expiresAt, reusable],
    );
    return rows[0] ? toLink(rows[0]) : null;
  }

  async findReusable(url: string): Promise<Link | null> {
    const { rows } = await this.db.query(
      `select id, code, url, created_at, expires_at from links
       where url = $1 and reusable and deleted_at is null`,
      [url],
    );
    return rows[0] ? toLink(rows[0]) : null;
  }

  async target(code: string): Promise<Target | null> {
    const { rows } = await this.db.query(
      "select url, expires_at from links where code = $1 and deleted_at is null",
      [code],
    );
    if (!rows[0]) return null;
    return { url: rows[0].url, expiresAt: rows[0].expires_at?.getTime() ?? null };
  }

  async get(code: string): Promise<(Link & { clicks: number; daily: { day: string; clicks: number }[] }) | null> {
    const [link, total, daily] = await Promise.all([
      this.db.query(
        "select id, code, url, created_at, expires_at from links where code = $1 and deleted_at is null",
        [code],
      ),
      this.db.query("select coalesce(sum(count), 0) as total from clicks where code = $1", [code]),
      this.db.query(
        `select to_char(day, 'YYYY-MM-DD') as day, count from clicks
         where code = $1 order by clicks.day desc limit 30`,
        [code],
      ),
    ]);
    if (!link.rows[0]) return null;
    return {
      ...toLink(link.rows[0]),
      clicks: Number(total.rows[0].total),
      daily: daily.rows.map((row) => ({ day: row.day, clicks: Number(row.count) })),
    };
  }

  /** Newest first. Pages by id, so later pages cost the same as the first. */
  async list(limit: number, before: string | null): Promise<Link[]> {
    const { rows } = await this.db.query(
      `select id, code, url, created_at, expires_at from links
       where deleted_at is null and ($1::bigint is null or id < $1::bigint)
       order by id desc limit $2`,
      [before, limit],
    );
    return rows.map(toLink);
  }

  async remove(code: string): Promise<boolean> {
    const { rows } = await this.db.query(
      "update links set deleted_at = now() where code = $1 and deleted_at is null returning id",
      [code],
    );
    return rows.length > 0;
  }

  async addClicks(counts: Map<string, number>): Promise<void> {
    // A fixed order stops two replicas deadlocking on the same rows.
    const entries = [...counts].sort(([a], [b]) => (a < b ? -1 : 1));
    await this.db.query(
      `insert into clicks (code, day, count)
       select code, (now() at time zone 'utc')::date, n
       from unnest($1::text[], $2::bigint[]) as batch (code, n)
       on conflict (code, day) do update set count = clicks.count + excluded.count`,
      [entries.map(([code]) => code), entries.map(([, n]) => n)],
    );
  }
}
