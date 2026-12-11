import type Database from 'better-sqlite3';
import type { AIProfile } from '../domain/types.js';

/** Source management writes, including the class and billing updates made when a source is deleted. */
export class AiSourceStore {
  constructor(
    private readonly db: Database.Database,
    private readonly listVisibleProfiles: (ownerId: string) => readonly Pick<AIProfile, 'id'>[],
  ) {}

  insertAIProfile(p: AIProfile): void {
    this.db
      .prepare(
        `INSERT INTO ai_profiles (id, owner_id, name, vendor, kind, model, models, base_url,
                                  secret_ref, shared, created_at, sort_order)
         VALUES (@id, @ownerId, @name, @vendor, @kind, @model, @models, @baseUrl,
                 @secretRef, @shared, @createdAt,
                 (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM ai_profiles))`,
      )
      .run({
        secretRef: null,
        baseUrl: null,
        ...p,
        models: p.models ? JSON.stringify(p.models) : null,
        shared: p.shared ? 1 : 0,
      });
  }

  /** At boot, reclaim credentials left by interrupted adds or deletes in the local secret store. */
  sweepOrphanKeys(): string[] {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'secrets'").get()) return [];
    return this.db.prepare(`DELETE FROM secrets WHERE ref GLOB 'ai-profile/*'
      AND NOT EXISTS (SELECT 1 FROM ai_profiles WHERE secret_ref = secrets.ref)
      RETURNING ref`).pluck().all() as string[];
  }

  setAIProfileShared(id: string, shared: boolean): void {
    this.db.prepare(`UPDATE ai_profiles SET shared = ? WHERE id = ?`).run(shared ? 1 : 0, id);
  }

  /** Single-select per owner: which source backs the management bot's LLM.
   *  Pass null to clear the owner's pick entirely. One transaction: a clear
   *  followed by a failed set (stale/foreign id) must not silently drop the
   *  existing pick. */
  setAIProfileMgmtLlm(ownerId: string, profileId: string | null, selected = true): void {
    if (!selected) {
      this.db.prepare('UPDATE ai_profiles SET mgmt_llm = 0 WHERE id = ? AND owner_id = ? AND mgmt_llm = 1').run(profileId, ownerId);
      return;
    }
    this.db.transaction(() => {
      this.db.prepare(`UPDATE ai_profiles SET mgmt_llm = 0 WHERE owner_id = ?`).run(ownerId);
      if (profileId) {
        const set = this.db
          .prepare(`UPDATE ai_profiles SET mgmt_llm = 1 WHERE id = ? AND owner_id = ?`)
          .run(profileId, ownerId);
        // Roll the clear back too — a stale/foreign id must not eat the pick.
        if (set.changes !== 1) throw new Error(`No AI profile ${profileId} owned by ${ownerId}`);
      }
    })();
  }

  /** Single-select installation-wide: the default source for NEW agents.
   *  Pass null to clear. Same transactional clear-then-set as mgmt_llm. */
  setAIProfileDefault(profileId: string | null, selected = true): void {
    if (!selected) {
      this.db.prepare('UPDATE ai_profiles SET default_source = 0 WHERE id = ? AND default_source = 1').run(profileId);
      return;
    }
    this.db.transaction(() => {
      this.db.prepare(`UPDATE ai_profiles SET default_source = 0 WHERE default_source = 1`).run();
      if (profileId) {
        const set = this.db
          .prepare(`UPDATE ai_profiles SET default_source = 1 WHERE id = ?`)
          .run(profileId);
        if (set.changes !== 1) throw new Error(`No AI profile ${profileId}`);
        // The default belongs at the top of every list it appears in.
        this.db
          .prepare(
            `UPDATE ai_profiles SET sort_order = (SELECT MIN(sort_order) - 1 FROM ai_profiles)
              WHERE id = ?`,
          )
          .run(profileId);
      }
    })();
  }

  /**
   * Move a source one place up or down in the owner's list by swapping
   * sort_order with the neighbour they can actually see — own profiles plus
   * shared ones — so the arrows move what the list shows, not what the table
   * happens to hold. Returns false at the ends. The order is one for the
   * installation: moving past a shared neighbour moves it for its owner too.
   */
  moveAIProfile(ownerId: string, id: string, dir: 'up' | 'down'): boolean {
    return this.db.transaction(() => {
      const list = this.listVisibleProfiles(ownerId);
      const i = list.findIndex((p) => p.id === id);
      const j = dir === 'up' ? i - 1 : i + 1;
      const me = list[i], neighbour = list[j];
      if (!me || !neighbour) return false;
      // Normalize the installation's order first if a key is tied. A third
      // profile sharing either endpoint's key could otherwise jump the swap.
      if (this.db.prepare('SELECT 1 FROM ai_profiles GROUP BY sort_order HAVING count(*) > 1 LIMIT 1').get()) {
        this.db.exec(`WITH ordered AS MATERIALIZED (
          SELECT id, row_number() OVER (ORDER BY sort_order, created_at, rowid) AS position FROM ai_profiles
        ) UPDATE ai_profiles SET sort_order = ordered.position FROM ordered WHERE ai_profiles.id = ordered.id`);
      }
      const read = this.db.prepare('SELECT sort_order FROM ai_profiles WHERE id = ?').pluck();
      const a = read.get(me.id), b = read.get(neighbour.id);
      const write = this.db.prepare('UPDATE ai_profiles SET sort_order = ? WHERE id = ?');
      write.run(b, me.id);
      write.run(a, neighbour.id);
      return true;
    })();
  }

  setAIProfileModel(id: string, model: string): void {
    this.db.prepare(`UPDATE ai_profiles SET model = ? WHERE id = ?`).run(model, id);
  }

  deleteAIProfile(id: string): void {
    this.db.transaction(() => {
      // Its readings still name it: kept as they were paid for (HB-0931),
      // with its account, whose removal takes it (HB-1179).
      this.db.prepare(`INSERT OR REPLACE INTO ai_profile_tombstones (id, name, vendor, kind, model, deleted_at, owner_id)
        SELECT id, name, vendor, kind, model, ?, owner_id FROM ai_profiles WHERE id = ?`).run(new Date().toISOString(), id);
      this.db.prepare(`DELETE FROM ai_profiles WHERE id = ?`).run(id);
      // A class naming it keeps its agents' own sources (night review).
      this.db.prepare(`UPDATE agent_classes SET ai_profile_id = NULL WHERE ai_profile_id = ?`).run(id);
    })();
  }

  setAIProfileModels(id: string, models: string[] | undefined): void {
    this.db
      .prepare(`UPDATE ai_profiles SET models = ? WHERE id = ?`)
      .run(models ? JSON.stringify(models) : null, id);
  }
}
