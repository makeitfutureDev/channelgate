import { getDb } from "../db/index.js";
export interface DirectRow { id: string; owner_id: string; provider: string; status: string; revision: number; data: string }
export interface OAuthFlowRow { state_hash: string; owner_id: string; session_id: string; origin: string; expires_ms: number; data: string }
export function directRows(ownerId: string): DirectRow[] {
  return getDb().prepare("SELECT * FROM direct_connections WHERE owner_id=? ORDER BY id").all(ownerId) as DirectRow[];
}
export function directRow(ownerId: string, id: string): DirectRow | null {
  return getDb().prepare("SELECT * FROM direct_connections WHERE owner_id=? AND id=?").get(ownerId, id) as DirectRow ?? null;
}
export function insertDirect(row: DirectRow): void {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const count = db.prepare("SELECT count(*) AS n FROM direct_connections WHERE owner_id=?").get(row.owner_id) as { n: number };
    if (count.n >= 10) throw new Error("At most ten direct accounts per person.");
    db.prepare("INSERT INTO direct_connections(id,owner_id,provider,status,revision,data) VALUES(?,?,?,?,?,?)")
      .run(row.id, row.owner_id, row.provider, row.status, row.revision, row.data);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
export function updateDirect(row: DirectRow, revision: number): boolean {
  return Boolean(getDb().prepare("UPDATE direct_connections SET data=?,status=?,revision=revision+1 WHERE id=? AND owner_id=? AND revision=?")
    .run(row.data, row.status, row.id, row.owner_id, revision).changes);
}
export function deleteDirect(ownerId: string, id: string): boolean {
  const db = getDb();
  db.prepare("DELETE FROM direct_oauth_flows WHERE owner_id=?").run(ownerId);
  return Boolean(db.prepare("DELETE FROM direct_connections WHERE id=? AND owner_id=?").run(id, ownerId).changes);
}
export function saveOAuthFlow(row: OAuthFlowRow): void {
  const db = getDb();
  db.prepare("DELETE FROM direct_oauth_flows WHERE expires_ms<? OR (owner_id=? AND session_id=?)").run(Date.now(), row.owner_id, row.session_id);
  db.prepare("INSERT INTO direct_oauth_flows(state_hash,owner_id,session_id,origin,expires_ms,data) VALUES(?,?,?,?,?,?)")
    .run(row.state_hash, row.owner_id, row.session_id, row.origin, row.expires_ms, row.data);
}
export function oauthFlow(hash: string): OAuthFlowRow | null {
  return getDb().prepare("SELECT * FROM direct_oauth_flows WHERE state_hash=? AND expires_ms>?").get(hash, Date.now()) as OAuthFlowRow ?? null;
}
export function consumeOAuthFlow(hash: string): boolean {
  return Boolean(getDb().prepare("DELETE FROM direct_oauth_flows WHERE state_hash=?").run(hash).changes);
}
