import type { Lockfile } from "../parsers/lock.js";

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Serializes a lockfile as canonical compact UTF-8 JSON text: fixed top-level
 * and record key order, records sorted by normalized path, no whitespace, no
 * BOM and one final LF (spec §6.4, §9.1).
 */
export function serializeLock(lock: Lockfile): string {
  const canonical = {
    lockfileVersion: 1,
    packageVersion: lock.packageVersion,
    configVersion: 1,
    targets: [...lock.targets],
    artifacts: [...lock.artifacts]
      .map((artifact) => ({
        path: artifact.path,
        kind: artifact.kind,
        sha256: artifact.sha256,
        source: artifact.source,
      }))
      .sort((a, b) => compareStrings(a.path, b.path)),
    managedBlocks: [...lock.managedBlocks]
      .map((block) => ({
        path: block.path,
        id: block.id,
        sha256: block.sha256,
      }))
      .sort(
        (a, b) => compareStrings(a.path, b.path) || compareStrings(a.id, b.id),
      ),
    managedConfigEntries: [...lock.managedConfigEntries]
      .map((entry) => ({
        path: entry.path,
        kind: entry.kind,
        value: entry.value,
      }))
      .sort((a, b) => compareStrings(a.path, b.path)),
    orphanedArtifacts: [...lock.orphanedArtifacts]
      .map((orphan) => ({
        path: orphan.path,
        kind: orphan.kind,
        previousSource: orphan.previousSource,
        lastKnownHash: orphan.lastKnownHash,
        orphanedInPackageVersion: orphan.orphanedInPackageVersion,
        orphanedAt: orphan.orphanedAt,
      }))
      .sort((a, b) => compareStrings(a.path, b.path)),
  };
  return `${JSON.stringify(canonical)}\n`;
}
