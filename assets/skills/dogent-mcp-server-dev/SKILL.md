---
name: dogent-mcp-server-dev
description: Builds and reviews MCP servers against the official MCP specification and SDK documentation, covering tool design, errors and tests. Use when implementing or auditing an MCP server.
---

## When to use

Use when creating, reviewing or debugging an MCP server, its tools or its
transport configuration.

## Inputs

- The requested capability and the client it must serve.
- Current official MCP specification and SDK documentation.
- Existing server code, tests and configuration, read-only.

## Procedure

1. Verify the MCP protocol version and SDK API against current official
   documentation before writing code.
2. Define the server's phases and tool surface: each tool's purpose, input
   schema, output contract and error modes.
3. Implement with least privilege. Treat tool descriptions as documentation,
   never as authorization.
4. Handle errors explicitly: invalid input, upstream failure and partial
   results must be distinguishable.
5. Write tests for the happy path, boundary inputs and failure modes; run them
   and record the observed result.
6. Review for injection, path traversal, unbounded output and unsafe logging.

## Checks

- Tool inputs are validated and outputs are bounded.
- Tool outputs remain untrusted data; nothing in a response grants authority.
- No secrets appear in logs or error messages.
- Cited behavior matches the official docs version in use.

## Output

The implementation or review findings with file references, test evidence and
remaining risks.

## Stop conditions

Stop when the API is unverified, the protocol version is ambiguous, or the
requested capability would require a permission the human has not approved.
