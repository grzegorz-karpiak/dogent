import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Diagnostic } from "../core/diagnostics.js";
import { sortDiagnostics } from "../core/diagnostics.js";
import type { ConfigTarget } from "../core/parsers/config.js";
import type { LockArtifactKind, LockManagedBlockId } from "../core/parsers/lock.js";
import {
  computePluginRegistrationValue,
  DEFAULT_LOCAL_PLUGIN_PATH,
} from "../opencode/plugin-wiring.js";
import { resolveRoot, type FsResult } from "./fs-safe.js";

const AGENTS_SOURCE = "assets/templates/agents-md-block.md";
const GITIGNORE_SOURCE = "assets/templates/gitignore-block.txt";

export const SKILL_IDS = [
  "dogent-roadmap",
  "dogent-backlog",
  "dogent-plan-task",
  "dogent-execute-plan",
  "dogent-clarify",
  "dogent-skill-authoring",
  "dogent-technical-docs",
  "dogent-mcp-server-dev",
  "dogent-browser-testing",
  "dogent-test-first",
  "dogent-debug-root-cause",
] as const;
export const AGENT_IDS = ["dogent-planner", "dogent-executor"] as const;

export interface ExpectedAsset {
  path: string;
  kind: LockArtifactKind;
  source: string;
}

export const EXPECTED_OPENCODE_ASSETS: readonly ExpectedAsset[] = [
  ...SKILL_IDS.map((id) => ({
    path: `.opencode/skills/${id}/SKILL.md`,
    kind: "skill" as const,
    source: `assets/skills/${id}/SKILL.md`,
  })),
  ...AGENT_IDS.map((id) => ({
    path: `.opencode/agents/${id}.md`,
    kind: "agent" as const,
    source: `assets/agents/${id}.md`,
  })),
  {
    path: ".opencode/dogent/plugin/package.json",
    kind: "plugin-manifest",
    source: "assets/opencode-plugin/package.json",
  },
  {
    path: ".opencode/dogent/plugin/index.js",
    kind: "plugin-bundle",
    source: "dist/opencode-plugin/index.js",
  },
  {
    path: ".opencode/dogent/plugin/tui.js",
    kind: "plugin-bundle",
    source: "dist/opencode-plugin/tui.js",
  },
];

export interface PackageAsset {
  path: string;
  kind: LockArtifactKind;
  source: string;
  content: Uint8Array;
}

export interface PackageTemplates {
  agentsMd: string;
  gitignore: string;
}

export interface PackageAssetProvider {
  loadTemplates(): FsResult<PackageTemplates>;
  loadOpenCodeAssets(): FsResult<readonly PackageAsset[]>;
}

export interface CanonicalManifestArtifact {
  path: string;
  kind: LockArtifactKind;
  source: string;
  content: Uint8Array;
  sha256: string;
}

export interface CanonicalBlockTemplate {
  id: LockManagedBlockId;
  path: "AGENTS.md" | ".gitignore";
  source: string;
  text: string;
  bytes: Uint8Array;
  sha256: string;
}

export interface CurrentPackageManifest {
  packageVersion: string;
  artifacts: CanonicalManifestArtifact[];
  blocks: CanonicalBlockTemplate[];
  pluginRegistration: { path: string; value: string } | null;
}

export interface BuildPackageManifestOptions {
  targets: readonly ConfigTarget[];
  opencodeConfigPath?: string | null;
  packageRoot: string;
  packageVersion: string;
  assetProvider?: PackageAssetProvider;
  localPluginPath?: string;
  diagnosticCategory?: Diagnostic["category"];
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function canonicalTextHash(
  input: string | Uint8Array,
): { ok: true; sha256: string; text: string } | { ok: false } {
  let text: string;
  if (typeof input === "string") {
    text = input;
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
      return { ok: false };
    }
  }
  const normalized = text.replace(/\r\n/g, "\n");
  return {
    ok: true,
    sha256: sha256Hex(Buffer.from(normalized, "utf8")),
    text: normalized,
  };
}

export function normalizeTemplate(
  input: Uint8Array,
): { ok: true; text: string; bytes: Buffer; hash: string } | { ok: false } {
  if (
    input.length >= 3 &&
    input[0] === 0xef &&
    input[1] === 0xbb &&
    input[2] === 0xbf
  ) {
    return { ok: false };
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(input);
  } catch {
    return { ok: false };
  }
  text = text.replace(/\r\n/g, "\n");
  if (text.length === 0) return { ok: false };
  if (!text.endsWith("\n")) text += "\n";
  const bytes = Buffer.from(text, "utf8");
  return { ok: true, text, bytes, hash: sha256Hex(bytes) };
}

function readPackageFile(path: string): Uint8Array | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

export function packageRootFrom(startDirectory: string): string | null {
  let directory = startDirectory;
  for (let depth = 0; depth < 8; depth += 1) {
    const manifest = readPackageFile(join(directory, "package.json"));
    if (manifest !== null) {
      try {
        const parsed = JSON.parse(Buffer.from(manifest).toString("utf8")) as {
          name?: unknown;
        };
        if (parsed.name === "dogent" || parsed.name === "@grzegorz-karpiak/dogent") return directory;
      } catch {
        // Keep searching upward.
      }
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return null;
}

export function readPackageVersion(packageRoot: string): string | null {
  const manifest = readPackageFile(join(packageRoot, "package.json"));
  if (manifest === null) return null;
  try {
    const parsed = JSON.parse(Buffer.from(manifest).toString("utf8")) as {
      name?: unknown;
      version?: unknown;
    };
    const validName = parsed.name === "dogent" || parsed.name === "@grzegorz-karpiak/dogent";
    if (
      !validName ||
      typeof parsed.version !== "string" ||
      parsed.version.length === 0
    ) {
      return null;
    }
    return parsed.version;
  } catch {
    return null;
  }
}

function assetFailure(
  code: string,
  category: Diagnostic["category"],
  path: string,
  message: string,
): FsResult<never> {
  return {
    ok: false,
    diagnostics: [
      {
        code,
        category,
        severity: "error",
        message,
        remediation:
          "Reinstall the package or restore its shipped assets; sync does not invent missing package assets.",
        path,
        line: null,
      },
    ],
  };
}

export function createDefaultAssetProvider(
  packageRoot: string,
  packageVersion: string | null,
  options: { code?: string; category?: Diagnostic["category"] } = {},
): PackageAssetProvider {
  const code = options.code ?? "INIT_PACKAGE_ASSET_ERROR";
  const category = options.category ?? "managed-assets";
  const read = (relativePath: string): Uint8Array | null =>
    readPackageFile(join(packageRoot, relativePath));
  return {
    loadTemplates(): FsResult<PackageTemplates> {
      const agentsRaw = read(AGENTS_SOURCE);
      if (agentsRaw === null) {
        return assetFailure(
          code,
          category,
          AGENTS_SOURCE,
          `Package template '${AGENTS_SOURCE}' is missing or unreadable.`,
        );
      }
      const gitignoreRaw = read(GITIGNORE_SOURCE);
      if (gitignoreRaw === null) {
        return assetFailure(
          code,
          category,
          GITIGNORE_SOURCE,
          `Package template '${GITIGNORE_SOURCE}' is missing or unreadable.`,
        );
      }
      const agents = normalizeTemplate(new Uint8Array(agentsRaw));
      if (!agents.ok) {
        return assetFailure(
          code,
          category,
          AGENTS_SOURCE,
          `Package template '${AGENTS_SOURCE}' is not valid non-empty UTF-8 text.`,
        );
      }
      const gitignore = normalizeTemplate(new Uint8Array(gitignoreRaw));
      if (!gitignore.ok) {
        return assetFailure(
          code,
          category,
          GITIGNORE_SOURCE,
          `Package template '${GITIGNORE_SOURCE}' is not valid non-empty UTF-8 text.`,
        );
      }
      return {
        ok: true,
        value: { agentsMd: agents.text, gitignore: gitignore.text },
      };
    },
    loadOpenCodeAssets(): FsResult<readonly PackageAsset[]> {
      const assets: PackageAsset[] = [];
      for (const expected of EXPECTED_OPENCODE_ASSETS) {
        const raw = read(expected.source);
        if (raw === null) {
          return assetFailure(
            code,
            category,
            expected.source,
            `Package asset '${expected.source}' is missing or unreadable.`,
          );
        }
        if (expected.kind === "plugin-manifest" && packageVersion !== null) {
          try {
            const parsed = JSON.parse(Buffer.from(raw).toString("utf8")) as {
              version?: unknown;
            };
            if (parsed.version !== packageVersion) {
              return assetFailure(
                code,
                category,
                expected.source,
                `Package plugin manifest version does not match root package version '${packageVersion}'.`,
              );
            }
          } catch {
            return assetFailure(
              code,
              category,
              expected.source,
              "Package plugin manifest is not valid JSON.",
            );
          }
        }
        assets.push({
          path: expected.path,
          kind: expected.kind,
          source: expected.source,
          content: new Uint8Array(raw),
        });
      }
      return { ok: true, value: assets };
    },
  };
}

function expectedSourceFor(kind: LockArtifactKind, path: string): string | null {
  if (kind === "plugin-manifest") {
    return path === ".opencode/dogent/plugin/package.json"
      ? "assets/opencode-plugin/package.json"
      : null;
  }
  if (kind === "plugin-bundle") {
    if (path === ".opencode/dogent/plugin/index.js") return "dist/opencode-plugin/index.js";
    if (path === ".opencode/dogent/plugin/tui.js") return "dist/opencode-plugin/tui.js";
    return null;
  }
  if (kind === "skill") {
    const match = /^\.opencode\/skills\/([^/]+)\/SKILL\.md$/.exec(path);
    return match === null ? null : `assets/skills/${match[1]}/SKILL.md`;
  }
  if (kind === "agent") {
    const match = /^\.opencode\/agents\/([^/]+)\.md$/.exec(path);
    return match === null ? null : `assets/agents/${match[1]}.md`;
  }
  const match = /^\.opencode\/commands\/([^/]+)\.md$/.exec(path);
  return match === null ? null : `assets/commands/${match[1]}.md`;
}

export function createSyncAssetProvider(
  packageRoot: string,
  packageVersion: string | null,
  options: { code?: string; category?: Diagnostic["category"] } = {},
): PackageAssetProvider {
  const code = options.code ?? "SYNC_PACKAGE_ASSET_ERROR";
  const category = options.category ?? "managed-assets";
  const templates = createDefaultAssetProvider(packageRoot, packageVersion, {
    code,
    category,
  });
  const read = (relativePath: string): Uint8Array | null =>
    readPackageFile(join(packageRoot, relativePath));
  return {
    loadTemplates: () => templates.loadTemplates(),
    loadOpenCodeAssets(): FsResult<readonly PackageAsset[]> {
      const assets: PackageAsset[] = [];
      const addAsset = (
        path: string,
        kind: LockArtifactKind,
        source: string,
      ): FsResult<never> | null => {
        const raw = read(source);
        if (raw === null) {
          return assetFailure(
            code,
            category,
            source,
            `Package asset '${source}' is missing or unreadable.`,
          );
        }
        if (kind === "plugin-manifest" && packageVersion !== null) {
          try {
            const parsed = JSON.parse(Buffer.from(raw).toString("utf8")) as {
              version?: unknown;
            };
            if (parsed.version !== packageVersion) {
              return assetFailure(
                code,
                category,
                source,
                `Package plugin manifest version does not match root package version '${packageVersion}'.`,
              );
            }
          } catch {
            return assetFailure(
              code,
              category,
              source,
              "Package plugin manifest is not valid JSON.",
            );
          }
        }
        assets.push({
          path,
          kind,
          source,
          content: new Uint8Array(raw),
        });
        return null;
      };
      const scanDirectory = (
        relativeDir: string,
        build: (
          name: string,
          isDirectory: boolean,
        ) => { path: string; kind: LockArtifactKind; source: string } | null,
      ): FsResult<never> | null => {
        const absolute = join(packageRoot, relativeDir);
        let names: string[];
        try {
          if (!lstatSync(absolute).isDirectory()) {
            return assetFailure(
              code,
              category,
              relativeDir,
              `Package asset directory '${relativeDir}' is not a directory.`,
            );
          }
          names = readdirSync(absolute).sort();
        } catch {
          return assetFailure(
            code,
            category,
            relativeDir,
            `Package asset directory '${relativeDir}' is missing or unreadable.`,
          );
        }
        for (const name of names) {
          const isDirectory = (() => {
            try {
              return lstatSync(join(absolute, name)).isDirectory();
            } catch {
              return false;
            }
          })();
          const built = build(name, isDirectory);
          if (built === null) {
            return assetFailure(
              code,
              category,
              `${relativeDir}/${name}`,
              `Package asset entry '${relativeDir}/${name}' is malformed or unsafe.`,
            );
          }
          const failure = addAsset(built.path, built.kind, built.source);
          if (failure !== null) return failure;
        }
        return null;
      };
      const skillFailure = scanDirectory("assets/skills", (name, isDirectory) =>
        isDirectory && /^[A-Za-z0-9._-]+$/.test(name)
          ? {
              path: `.opencode/skills/${name}/SKILL.md`,
              kind: "skill" as const,
              source: `assets/skills/${name}/SKILL.md`,
            }
          : null,
      );
      if (skillFailure !== null) return skillFailure;
      {
        const failure = scanDirectory("assets/agents", (name, isDirectory) => {
          const match = /^([A-Za-z0-9._-]+)\.md$/.exec(name);
          return !isDirectory && match !== null
            ? {
                path: `.opencode/agents/${match[1]}.md`,
                kind: "agent" as const,
                source: `assets/agents/${name}`,
              }
            : null;
        });
        if (failure !== null) return failure;
      }
      const pluginManifestFailure = addAsset(
        ".opencode/dogent/plugin/package.json",
        "plugin-manifest",
        "assets/opencode-plugin/package.json",
      );
      if (pluginManifestFailure !== null) return pluginManifestFailure;
      const pluginBundleFailure = addAsset(
        ".opencode/dogent/plugin/index.js",
        "plugin-bundle",
        "dist/opencode-plugin/index.js",
      );
      if (pluginBundleFailure !== null) return pluginBundleFailure;
      const tuiBundleFailure = addAsset(
        ".opencode/dogent/plugin/tui.js",
        "plugin-bundle",
        "dist/opencode-plugin/tui.js",
      );
      if (tuiBundleFailure !== null) return tuiBundleFailure;
      return { ok: true, value: assets };
    },
  };
}

export function validateProviderAssets(
  assets: readonly PackageAsset[],
  options: {
    code?: string;
    category?: Diagnostic["category"];
    diagnosticPathPrefix?: string;
    allowArbitrarySet?: boolean;
  } = {},
): { ok: true; assets: readonly PackageAsset[] } | { ok: false; diagnostics: Diagnostic[] } {
  const code = options.code ?? "INIT_PACKAGE_ASSET_ERROR";
  const category = options.category ?? "managed-assets";
  const diagnostics: Diagnostic[] = [];
  const report = (
    message: string,
    remediation: string,
    path: string | null,
  ): void => {
    diagnostics.push({
      code,
      category,
      severity: "error",
      message,
      remediation,
      path,
      line: null,
    });
  };
  const expected = new Map(EXPECTED_OPENCODE_ASSETS.map((asset) => [asset.path, asset]));
  const seen = new Set<string>();
  const seenSources = new Set<string>();
  if (!options.allowArbitrarySet && assets.length !== EXPECTED_OPENCODE_ASSETS.length) {
    report(
      `Package asset set must contain exactly ${EXPECTED_OPENCODE_ASSETS.length} files, found ${assets.length}.`,
      "Restore the package's shipped OpenCode assets.",
      null,
    );
  }
  for (const asset of assets) {
    const wanted = options.allowArbitrarySet
      ? undefined
      : expected.get(asset.path);
    if (!options.allowArbitrarySet && wanted === undefined) {
      report(
        `Unexpected packaged OpenCode asset destination '${asset.path}'.`,
        "Restore the package's shipped OpenCode asset manifest.",
        asset.path,
      );
      continue;
    }
    if (seen.has(asset.path)) {
      report(
        `Duplicate packaged OpenCode asset destination '${asset.path}'.`,
        "Restore a unique package asset manifest.",
        asset.path,
      );
    }
    seen.add(asset.path);
    if (seenSources.has(asset.source)) {
      report(
        `Duplicate packaged OpenCode asset source '${asset.source}'.`,
        "Restore a unique package asset manifest.",
        asset.source,
      );
    }
    seenSources.add(asset.source);
    const expectedSource = expectedSourceFor(asset.kind, asset.path);
    if (
      expectedSource === null ||
      asset.source !== expectedSource ||
      (wanted !== undefined &&
        (asset.kind !== wanted.kind || asset.source !== wanted.source))
    ) {
      report(
        `Packaged OpenCode asset '${asset.path}' has inconsistent kind or source metadata.`,
        "Restore the package's shipped OpenCode asset manifest.",
        asset.path,
      );
    }
    if (!canonicalTextHash(asset.content).ok) {
      report(
        `Packaged OpenCode asset '${asset.source}' is not valid UTF-8 text.`,
        "Restore the package's shipped OpenCode assets.",
        asset.source,
      );
    }
  }
  if (!options.allowArbitrarySet) {
    for (const wanted of EXPECTED_OPENCODE_ASSETS) {
      if (!seen.has(wanted.path)) {
        report(
          `Packaged OpenCode asset '${wanted.source}' is missing.`,
          "Restore the package's shipped OpenCode assets.",
          wanted.source,
        );
      }
    }
  }
  if (diagnostics.length > 0) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }
  return { ok: true, assets };
}

/**
 * Builds the complete canonical manifest of the currently installed package
 * for the selected target profile. Missing or inconsistent assets abort before
 * any project write (spec §9.3).
 */
export function buildCurrentPackageManifest(
  options: BuildPackageManifestOptions,
): FsResult<CurrentPackageManifest> {
  const root = resolveRoot(options.packageRoot);
  if (!root.ok) return root;
  const category = options.diagnosticCategory ?? "managed-assets";
  const provider =
    options.assetProvider ??
    createSyncAssetProvider(root.value, options.packageVersion, {
      code: "SYNC_PACKAGE_ASSET_ERROR",
      category,
    });
  const diagnostics: Diagnostic[] = [];
  const opencodeSelected = options.targets.includes("opencode");
  const agentsSelected = options.targets.includes("agents-md");

  const templatesResult = provider.loadTemplates();
  const blocks: CanonicalBlockTemplate[] = [];
  if (!templatesResult.ok) {
    diagnostics.push(...templatesResult.diagnostics);
  } else {
    const normalizedAgents = normalizeTemplate(
      Buffer.from(templatesResult.value.agentsMd, "utf8"),
    );
    if (agentsSelected) {
      if (!normalizedAgents.ok) {
        diagnostics.push({
          code: "SYNC_PACKAGE_ASSET_ERROR",
          category,
          severity: "error",
          message: "AGENTS.md managed-block template is not valid non-empty UTF-8 text.",
          remediation: "Restore the package's shipped template assets.",
          path: AGENTS_SOURCE,
          line: null,
        });
      } else {
        blocks.push({
          id: "dogent",
          path: "AGENTS.md",
          source: AGENTS_SOURCE,
          text: normalizedAgents.text,
          bytes: new Uint8Array(normalizedAgents.bytes),
          sha256: normalizedAgents.hash,
        });
      }
    }
    const normalizedGitignore = normalizeTemplate(
      Buffer.from(templatesResult.value.gitignore, "utf8"),
    );
    if (!normalizedGitignore.ok) {
      diagnostics.push({
        code: "SYNC_PACKAGE_ASSET_ERROR",
        category,
        severity: "error",
        message: ".gitignore managed-block template is not valid non-empty UTF-8 text.",
        remediation: "Restore the package's shipped template assets.",
        path: GITIGNORE_SOURCE,
        line: null,
      });
    } else {
      blocks.push({
        id: "dogent-gitignore",
        path: ".gitignore",
        source: GITIGNORE_SOURCE,
        text: normalizedGitignore.text,
        bytes: new Uint8Array(normalizedGitignore.bytes),
        sha256: normalizedGitignore.hash,
      });
    }
  }

  const artifacts: CanonicalManifestArtifact[] = [];
  let pluginRegistration: CurrentPackageManifest["pluginRegistration"] = null;
  if (opencodeSelected) {
    const assetsResult = provider.loadOpenCodeAssets();
    if (!assetsResult.ok) {
      diagnostics.push(...assetsResult.diagnostics);
    } else {
      const validated = validateProviderAssets(assetsResult.value, {
        code: "SYNC_PACKAGE_ASSET_ERROR",
        category,
        allowArbitrarySet: true,
      });
      if (!validated.ok) {
        diagnostics.push(...validated.diagnostics);
      } else {
        for (const asset of validated.assets) {
          const hashed = canonicalTextHash(asset.content);
          if (hashed.ok) {
            artifacts.push({
              path: asset.path,
              kind: asset.kind,
              source: asset.source,
              content: new Uint8Array(asset.content),
              sha256: hashed.sha256,
            });
          }
        }
      }
    }
    const configPath = options.opencodeConfigPath ?? null;
    if (configPath === null) {
      diagnostics.push({
        code: "SYNC_PACKAGE_ASSET_ERROR",
        category: "configuration",
        severity: "error",
        message: "The opencode target is selected but no OpenCode config path is configured.",
        remediation: "Restore dogent.config.json opencode.config before running sync.",
        path: "dogent.config.json",
        line: null,
      });
    } else {
      const computed = computePluginRegistrationValue(configPath, {
        localPluginPath: options.localPluginPath ?? DEFAULT_LOCAL_PLUGIN_PATH,
      });
      if (!computed.ok) {
        diagnostics.push(...computed.diagnostics);
      } else {
        pluginRegistration = { path: configPath, value: computed.value };
      }
    }
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
  }
  return {
    ok: true,
    value: {
      packageVersion: options.packageVersion,
      artifacts: artifacts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      blocks,
      pluginRegistration,
    },
  };
}
