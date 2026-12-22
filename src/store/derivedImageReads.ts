import type Database from 'better-sqlite3';
import type { DerivedImage } from '../domain/types.js';

function rowToDerivedImage(r: any): DerivedImage {
  return {
    name: r.name,
    tag: r.tag,
    base: r.base,
    basePackages: String(r.base_packages ?? '').split(' ').filter(Boolean),
    dockerfile: r.dockerfile,
    buildId: r.build_id ?? undefined,
    status: r.status,
    error: r.error ?? null,
    createdBy: r.created_by,
    createdAt: r.created_at,
    builtAt: r.built_at ?? null,
  };
}

export function readDerivedImage(db: Database.Database, name: string): DerivedImage | undefined {
  const row = db.prepare('SELECT * FROM derived_images WHERE name = ?').get(name);
  return row ? rowToDerivedImage(row) : undefined;
}

export function readDerivedImages(db: Database.Database): DerivedImage[] {
  return db.prepare('SELECT * FROM derived_images ORDER BY name').all().map(rowToDerivedImage);
}
