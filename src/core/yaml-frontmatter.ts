import {
	type DocumentOptions,
	isAlias,
	isMap,
	isScalar,
	isSeq,
	type Node,
	type ParseOptions,
	parseAllDocuments,
	type SchemaOptions,
} from "yaml";
import {
	type Diagnostic,
	type DiagnosticCategory,
	sortDiagnostics,
} from "./diagnostics.js";

export const YAML_FRONTMATTER_DIAGNOSTIC_CODES = [
	"YAML_FRONTMATTER_DOCUMENT_COUNT",
	"YAML_FRONTMATTER_PARSE_ERROR",
	"YAML_FRONTMATTER_PARSE_WARNING",
	"YAML_FRONTMATTER_ROOT_NOT_MAPPING",
	"YAML_FRONTMATTER_DIRECTIVE",
	"YAML_FRONTMATTER_ALIAS",
	"YAML_FRONTMATTER_TAG",
	"YAML_FRONTMATTER_NON_SCALAR_KEY",
	"YAML_FRONTMATTER_TO_JS",
	"YAML_FRONTMATTER_FIELD_INVALID",
] as const;

export type YamlFrontmatterDiagnosticCode =
	(typeof YAML_FRONTMATTER_DIAGNOSTIC_CODES)[number];

export interface YamlFrontmatterOptions {
	/** Project-relative document path attached to every diagnostic. */
	path?: string | null;
	/** Diagnostic category for parse failures; defaults to `configuration`. */
	category?: DiagnosticCategory;
	/** Keys that must map to a non-empty string, e.g. `["name", "description"]`. */
	requiredStringFields?: readonly string[];
}

export type YamlFrontmatterResult =
	| { ok: true; value: Record<string, unknown> }
	| { ok: false; diagnostics: Diagnostic[] };

/** The exact parser options used for YAML frontmatter. */
const PARSE_OPTIONS: ParseOptions & DocumentOptions & SchemaOptions = {
	version: "1.2",
	schema: "core",
	strict: true,
	uniqueKeys: true,
	stringKeys: true,
	merge: false,
	resolveKnownTags: false,
	customTags: [],
};

const DEFAULT_TAG_HANDLE = "!!";
const DEFAULT_TAG_PREFIX = "tag:yaml.org,2002:";

function lineAt(text: string, offset: number): number {
	let line = 1;
	const limit = Math.min(offset, text.length);
	for (let index = 0; index < limit; index += 1) {
		if (text.charCodeAt(index) === 0x0a) line += 1;
	}
	return line;
}

function nodeLine(text: string, node: Node): number | null {
	const start = node.range?.[0];
	return start === undefined ? null : lineAt(text, start);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses YAML 1.2 frontmatter strictly: exactly one document, a mapping root,
 * no parser errors or warnings, no directives, aliases or explicit tags, and
 * scalar mapping keys only. The value is obtained from `toJS` only after the
 * AST checks, and never used to rewrite the source.
 */
export function parseYamlFrontmatter(
	input: string,
	options: YamlFrontmatterOptions = {},
): YamlFrontmatterResult {
	const path = options.path ?? null;
	const category = options.category ?? "configuration";
	const requiredFields = options.requiredStringFields ?? [];
	const diagnostics: Diagnostic[] = [];

	const report = (
		code: YamlFrontmatterDiagnosticCode,
		message: string,
		line: number | null,
		remediation: string,
	): void => {
		diagnostics.push({
			code,
			category,
			severity: "error",
			message,
			remediation,
			path,
			line,
		});
	};

	const documents = parseAllDocuments(input, PARSE_OPTIONS);

	for (const document of documents) {
		for (const error of document.errors) {
			report(
				"YAML_FRONTMATTER_PARSE_ERROR",
				`invalid YAML: ${error.message}`,
				error.linePos?.[0]?.line ?? null,
				"Fix the YAML syntax; the frontmatter must be a single valid YAML 1.2 mapping.",
			);
		}
		for (const warning of document.warnings) {
			report(
				"YAML_FRONTMATTER_PARSE_WARNING",
				`YAML warning: ${warning.message}`,
				warning.linePos?.[0]?.line ?? null,
				"Remove the construct that triggers the warning; aliases, tags and directives are not allowed.",
			);
		}
	}

	if (documents.length !== 1) {
		report(
			"YAML_FRONTMATTER_DOCUMENT_COUNT",
			`expected exactly one YAML document, found ${documents.length}`,
			null,
			"Keep a single frontmatter document; remove extra '---' separators.",
		);
		return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
	}

	const document = documents[0];
	if (document === undefined) {
		return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
	}

	const yamlDirective = document.directives.yaml;
	if (yamlDirective.explicit === true) {
		report(
			"YAML_FRONTMATTER_DIRECTIVE",
			`explicit %YAML ${yamlDirective.version} directive`,
			1,
			"Remove the %YAML directive; the frontmatter is parsed as YAML 1.2.",
		);
	}
	const tagHandles = Object.keys(document.directives.tags);
	if (
		tagHandles.some((handle) => handle !== DEFAULT_TAG_HANDLE) ||
		document.directives.tags[DEFAULT_TAG_HANDLE] !== DEFAULT_TAG_PREFIX
	) {
		report(
			"YAML_FRONTMATTER_DIRECTIVE",
			"custom %TAG directive",
			1,
			"Remove the %TAG directive; only standard YAML 1.2 core tags are allowed.",
		);
	}

	const root = document.contents;
	if (root === null || !isMap(root)) {
		report(
			"YAML_FRONTMATTER_ROOT_NOT_MAPPING",
			root === null
				? "document root must be a YAML mapping, found nothing"
				: `document root must be a YAML mapping, found ${root.constructor.name}`,
			root === null ? null : nodeLine(input, root),
			"Start the frontmatter with 'key: value' pairs, not a scalar or a sequence.",
		);
	} else {
		const walk = (node: Node): void => {
			if (isAlias(node)) {
				report(
					"YAML_FRONTMATTER_ALIAS",
					"YAML alias is not allowed",
					nodeLine(input, node),
					"Remove the anchor/alias ('&name' / '*name'); write the value out.",
				);
				return;
			}
			if (node.tag !== undefined && node.tag !== null) {
				report(
					"YAML_FRONTMATTER_TAG",
					`explicit YAML tag "${node.tag}" is not allowed`,
					nodeLine(input, node),
					"Remove the explicit tag; plain YAML 1.2 core values are enough.",
				);
			}
			if (isMap(node)) {
				for (const pair of node.items) {
					const key = pair.key as Node | null;
					if (key !== null) {
						walk(key);
						if (!isScalar(key)) {
							report(
								"YAML_FRONTMATTER_NON_SCALAR_KEY",
								"mapping keys must be scalars",
								nodeLine(input, key),
								"Replace the collection or alias key with a scalar key.",
							);
						}
					}
					const value = pair.value as Node | null;
					if (value !== null) walk(value);
				}
			} else if (isSeq(node)) {
				for (const item of node.items) {
					if (item !== null) walk(item as Node);
				}
			}
		};
		walk(root);
	}

	if (diagnostics.length > 0) {
		return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
	}

	let converted: unknown;
	try {
		converted = document.toJS({ maxAliasCount: 0 });
	} catch (error) {
		report(
			"YAML_FRONTMATTER_TO_JS",
			`frontmatter cannot be converted to a plain value: ${error instanceof Error ? error.message : String(error)}`,
			null,
			"Remove the YAML feature the conversion rejects.",
		);
		return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
	}

	if (!isRecord(converted)) {
		report(
			"YAML_FRONTMATTER_ROOT_NOT_MAPPING",
			"document root did not convert to a mapping",
			null,
			"Start the frontmatter with 'key: value' pairs.",
		);
		return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
	}

	// Null prototype: untrusted frontmatter keys become own properties only.
	const value: Record<string, unknown> = Object.assign(
		Object.create(null),
		converted,
	);

	const rootMap = document.contents;
	for (const field of requiredFields) {
		const fieldValue = value[field];
		if (typeof fieldValue !== "string" || fieldValue.length === 0) {
			const keyLine =
				rootMap !== null && isMap(rootMap)
					? rootMap.items
							.map((pair) => (isScalar(pair.key) ? pair.key : null))
							.find((key) => key !== null && key.value === field)
					: undefined;
			report(
				"YAML_FRONTMATTER_FIELD_INVALID",
				`field "${field}" must be a non-empty string`,
				keyLine ? nodeLine(input, keyLine) : null,
				`Provide one non-empty string value for "${field}".`,
			);
		}
	}

	if (diagnostics.length > 0) {
		return { ok: false, diagnostics: sortDiagnostics(diagnostics) };
	}

	return { ok: true, value };
}
