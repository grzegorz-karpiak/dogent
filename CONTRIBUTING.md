# Contributing to Dōgent

Thank you for wanting to contribute! This project welcomes improvements, bug fixes, and documentation enhancements.

## Development Workflow

1. **Fork the repository** and clone locally
2. **Create a branch** from `main` for your change
3. **Run the development checks**:
   ```bash
   pnpm install
   pnpm run build
   pnpm run typecheck
   pnpm run lint
   pnpm run test:unit
   pnpm run test:integration
   ```
4. **Write clear commit messages** in Conventional Commits format:
   ```
   feat(api): add new planning capability
   fix(guard): correct shell safety rule
   docs(readme): update scoped install instructions
   ```
5. **Ensure all checks pass** before submitting a pull request
6. **Write a clear PR description** covering the title, change summary, checklist, and risk statement

## Publishing

Prerelease versions are published under the `beta` dist-tag by default via
`publishConfig.tag`. `prepublishOnly` runs lint, typecheck, unit, and
integration tests before any publish, and `prepack` builds the CLI and plugin
bundles.

```bash
npm publish --access public
```

For a stable release, remove or update `publishConfig.tag` before publishing.

## Code Style

- Use TypeScript with strict mode
- Follow the existing code patterns in the repository
- Keep functions small and focused
- Add tests for new functionality
- Update documentation if API or behavior changes

## Pull Request Process

- Target branch: `main`
- Include a clear title, description, checklist, and risk statement
- Address any reviewer feedback promptly
- Maintainers will review and either merge or request changes

## License

By contributing, you agree that your contributions will be licensed under the Apache License 2.0, the same as this project.

## Questions or Issues

- Open a GitHub Issue for bugs or feature requests
- Discuss RFCs in the Discussions tab (if enabled)
