import assert from "node:assert/strict";
import test from "node:test";
import { compareDiagnostics } from "../../../src/core/diagnostics.js";
import {
	parseYamlFrontmatter,
	YAML_FRONTMATTER_DIAGNOSTIC_CODES,
	type YamlFrontmatterDiagnosticCode,
	type YamlFrontmatterResult,
} from "../../../src/core/yaml-frontmatter.js";

interface Fixture {
	name: string;
	yaml: string;
	expected: "accept" | "reject";
	code?: YamlFrontmatterDiagnosticCode;
	fields?: readonly string[];
}

/**
 * Mirrors the 57 fixtures of SPIKE §G.2. The three scalar-key cases that the
 * harness expected to reject are accepted here, per the §G.3 amendment.
 */
const FIXTURES: readonly Fixture[] = [
	// valid
	{
		name: "valid-basic",
		yaml: "name: payments-tools\ndescription: Helps with payments\nlicense: MIT\nmetadata:\n  owner: team\n",
		expected: "accept",
		fields: ["name", "description"],
	},
	{
		name: "valid-folded-description",
		yaml: "name: folded\ndescription: >-\n  one long\n  description\n",
		expected: "accept",
	},
	{
		name: "valid-literal-description",
		yaml: "name: literal\ndescription: |\n  line one\n  line two\n",
		expected: "accept",
	},
	{
		name: "valid-leading-document-start",
		yaml: "---\nname: leading\n",
		expected: "accept",
	},
	{
		name: "valid-document-end",
		yaml: "name: ending\n...\n",
		expected: "accept",
	},
	{
		name: "valid-crlf",
		yaml: "name: crlf\r\ndescription: windows\r\n",
		expected: "accept",
	},
	{
		name: "valid-quoted-numeric-key",
		yaml: '"1": value\n',
		expected: "accept",
	},
	{
		name: "valid-anchor-without-alias",
		yaml: "name: &anchor value\n",
		expected: "accept",
	},
	{ name: "valid-merge-disabled", yaml: "<<: value\n", expected: "accept" },
	{
		name: "valid-yaml12-scalars",
		yaml: "strings: [yes, no, on, off]\nnullValue: ~\ndate: 2026-01-01\nnumber: 012\n",
		expected: "accept",
	},

	// document
	{
		name: "reject-multiple-documents",
		yaml: "a: 1\n---\nb: 2\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_DOCUMENT_COUNT",
	},
	{
		name: "reject-multiple-documents-second-error",
		yaml: "a: 1\n---\nb: 2\n  c: 3\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_DOCUMENT_COUNT",
	},
	{
		name: "reject-trailing-document-start",
		yaml: "a: 1\n---\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_DOCUMENT_COUNT",
	},
	{
		name: "reject-empty-input",
		yaml: "",
		expected: "reject",
		code: "YAML_FRONTMATTER_DOCUMENT_COUNT",
	},
	{
		name: "reject-comments-only",
		yaml: "# nothing here\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_DOCUMENT_COUNT",
	},
	{
		name: "reject-empty-document",
		yaml: "---\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_ROOT_NOT_MAPPING",
	},
	{
		name: "reject-root-scalar",
		yaml: "just text\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_ROOT_NOT_MAPPING",
	},
	{
		name: "reject-root-sequence",
		yaml: "- a\n- b\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_ROOT_NOT_MAPPING",
	},
	{
		name: "reject-root-null",
		yaml: "null\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_ROOT_NOT_MAPPING",
	},

	// duplicate
	{
		name: "reject-duplicate-root-key",
		yaml: "a: 1\na: 2\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_PARSE_ERROR",
	},
	{
		name: "reject-duplicate-nested-key",
		yaml: "outer:\n  a: 1\n  a: 2\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_PARSE_ERROR",
	},
	{
		name: "reject-duplicate-coerced-key",
		yaml: '1: a\n"1": b\n',
		expected: "reject",
		code: "YAML_FRONTMATTER_PARSE_ERROR",
	},

	// alias
	{
		name: "reject-alias-value",
		yaml: "base: &b\n  a: 1\ncopy: *b\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_ALIAS",
	},
	{
		name: "reject-alias-key-explicit",
		yaml: "a: &x 1\n*x: value\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_ALIAS",
	},
	{
		name: "reject-alias-key-ambiguous",
		yaml: "*k: value\n",
		expected: "reject",
	},
	{
		name: "reject-merge-alias",
		yaml: "base: &b\n  a: 1\nmerged:\n  <<: *b\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_ALIAS",
	},

	// tag
	{
		name: "reject-tag-str-on-value",
		yaml: "value: !!str 1\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_TAG",
	},
	{
		name: "reject-tag-map-on-root",
		yaml: "!!map\na: 1\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_TAG",
	},
	{
		name: "reject-tag-binary",
		yaml: "data: !!binary aGVsbG8=\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_TAG",
	},
	{
		name: "reject-custom-tag",
		yaml: "data: !foo bar\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_TAG",
	},
	{
		name: "reject-tag-on-key",
		yaml: "!!str key: value\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_TAG",
	},

	// directive
	{
		name: "reject-yaml-directive-1.2",
		yaml: "%YAML 1.2\n---\na: 1\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_DIRECTIVE",
	},
	{
		name: "reject-yaml-directive-1.1",
		yaml: "%YAML 1.1\n---\na: 1\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_DIRECTIVE",
	},
	{
		name: "reject-yaml-directive-1.3",
		yaml: "%YAML 1.3\n---\na: 1\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_DIRECTIVE",
	},
	{
		name: "reject-tag-directive",
		yaml: "%TAG !e! tag:example.com,2000:\n---\na: 1\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_DIRECTIVE",
	},
	{
		name: "reject-tag-directive-redefines-default-handle",
		yaml: "%TAG !! tag:example.com,2000:\n---\na: 1\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_DIRECTIVE",
	},

	// key (numeric/boolean/null scalar keys accepted per §G.3)
	{
		name: "accept-unquoted-numeric-key",
		yaml: "1: value\n",
		expected: "accept",
	},
	{
		name: "accept-unquoted-boolean-key",
		yaml: "true: value\n",
		expected: "accept",
	},
	{ name: "accept-unquoted-null-key", yaml: "~: value\n", expected: "accept" },
	{
		name: "reject-complex-sequence-key",
		yaml: "? [a, b]\n: value\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_NON_SCALAR_KEY",
	},
	{
		name: "reject-complex-map-key",
		yaml: "? {a: b}\n: value\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_NON_SCALAR_KEY",
	},

	// field
	{
		name: "reject-name-sequence",
		yaml: "name: [a]\ndescription: d\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},
	{
		name: "reject-name-mapping",
		yaml: "name: {a: b}\ndescription: d\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},
	{
		name: "reject-name-null",
		yaml: "name: ~\ndescription: d\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},
	{
		name: "reject-name-boolean",
		yaml: "name: true\ndescription: d\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},
	{
		name: "reject-name-number",
		yaml: "name: 7\ndescription: d\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},
	{
		name: "reject-name-empty-string",
		yaml: 'name: ""\ndescription: d\n',
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},
	{
		name: "reject-description-sequence",
		yaml: "name: x\ndescription: [a]\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},
	{
		name: "reject-description-mapping",
		yaml: "name: x\ndescription: {a: b}\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},
	{
		name: "reject-description-null",
		yaml: "name: x\ndescription: ~\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},
	{
		name: "reject-description-boolean",
		yaml: "name: x\ndescription: true\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},
	{
		name: "reject-description-number",
		yaml: "name: x\ndescription: 7\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},
	{
		name: "reject-description-empty-string",
		yaml: 'name: x\ndescription: ""\n',
		expected: "reject",
		code: "YAML_FRONTMATTER_FIELD_INVALID",
		fields: ["name", "description"],
	},

	// parser-error
	{
		name: "reject-bad-indentation",
		yaml: "a: 1\n  b: 2\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_PARSE_ERROR",
	},
	{
		name: "reject-unclosed-quote",
		yaml: 'name: "unclosed\n',
		expected: "reject",
		code: "YAML_FRONTMATTER_PARSE_ERROR",
	},
	{
		name: "reject-tab-indentation",
		yaml: "a:\n\tb: 1\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_PARSE_ERROR",
	},
	{
		name: "reject-flow-error",
		yaml: "a: [1, 2\n",
		expected: "reject",
		code: "YAML_FRONTMATTER_PARSE_ERROR",
	},
];

function failureCodes(result: YamlFrontmatterResult): string[] {
	return result.ok
		? []
		: result.diagnostics.map((diagnostic) => diagnostic.code);
}

for (const fixture of FIXTURES) {
	test(`SPIKE §G.2 ${fixture.name}`, () => {
		const result = parseYamlFrontmatter(fixture.yaml, {
			requiredStringFields: fixture.fields,
		});

		if (fixture.expected === "accept") {
			assert.equal(
				result.ok,
				true,
				`expected accept, got ${failureCodes(result).join(", ")}`,
			);
			return;
		}

		assert.equal(result.ok, false, "expected reject");
		if (fixture.code !== undefined) {
			assert.equal(
				failureCodes(result).includes(fixture.code),
				true,
				`expected ${fixture.code} in ${failureCodes(result)}`,
			);
		}
	});
}

test("exposes the closed YAML frontmatter diagnostic code set", () => {
	assert.deepEqual(YAML_FRONTMATTER_DIAGNOSTIC_CODES, [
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
	]);
});

test("attaches path, category and source line to every diagnostic", () => {
	const result = parseYamlFrontmatter("a: 1\na: 2\n", {
		path: "fixtures/SKILL.md",
		category: "project-skills",
	});

	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.equal(result.diagnostics.length > 0, true);
	for (const diagnostic of result.diagnostics) {
		assert.equal(diagnostic.path, "fixtures/SKILL.md");
		assert.equal(diagnostic.category, "project-skills");
		assert.equal(diagnostic.severity, "error");
		assert.equal(typeof diagnostic.remediation, "string");
	}
	assert.equal(
		result.diagnostics.some((diagnostic) => diagnostic.line === 2),
		true,
	);
});

test("returns diagnostics in canonical order", () => {
	const result = parseYamlFrontmatter("%YAML 1.2\n---\ndata: !foo bar\n");

	assert.equal(result.ok, false);
	if (result.ok) return;
	const expected = [...result.diagnostics].sort(compareDiagnostics);
	assert.deepEqual(result.diagnostics, expected);
});

test("returns a null-prototype value that keeps extra metadata keys", () => {
	const result = parseYamlFrontmatter(
		"name: tools\nlicense: MIT\nmetadata:\n  owner: team\n",
	);

	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(Object.getPrototypeOf(result.value), null);
	assert.equal(result.value.name, "tools");
	assert.equal(result.value.license, "MIT");
	assert.deepEqual(
		{ ...(result.value.metadata as Record<string, unknown>) },
		{ owner: "team" },
	);
});

test("normalizes scalar mapping keys to their string forms", () => {
	const result = parseYamlFrontmatter(
		"1: numeric\ntrue: boolean\n~: nullish\n",
	);

	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.deepEqual(Object.keys(result.value).sort(), ["1", "true", "~"].sort());
});

test("validates required string fields only when the option is given", () => {
	const withoutFields = parseYamlFrontmatter("name: [a]\n");
	assert.equal(withoutFields.ok, true);

	const withFields = parseYamlFrontmatter("name: [a]\n", {
		requiredStringFields: ["name"],
	});
	assert.equal(withFields.ok, false);
	if (!withFields.ok) {
		assert.deepEqual(
			withFields.diagnostics.map((diagnostic) => diagnostic.code),
			["YAML_FRONTMATTER_FIELD_INVALID"],
		);
	}
});

test("reports a multi-document input once and names the count", () => {
	const result = parseYamlFrontmatter("a: 1\n---\nb: 2\n");

	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.equal(
		result.diagnostics.filter(
			(diagnostic) => diagnostic.code === "YAML_FRONTMATTER_DOCUMENT_COUNT",
		).length,
		1,
	);
	assert.equal(
		result.diagnostics.some((diagnostic) =>
			diagnostic.message.includes("found 2"),
		),
		true,
	);
});
