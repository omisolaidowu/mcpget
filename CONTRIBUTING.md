# Contributing

Thanks for helping build MCPGet. Check the implementation plan and open issues before proposing work. Do not begin a later milestone without direction from the project owner.

## Local setup

Use Node.js 20 or newer and npm. Clone the repository, run `npm install`, and use the scripts in `package.json` for linting, type checking, tests, formatting, and building.

Run `npm run build` before `npm test` because some CLI tests exercise the built executable. Run `npm run test:acceptance`, `npm run lint`, and `npm run typecheck` for the full quality gates. GitHub and Registry discovery tests use mocked responses; do not add live external API calls to the regular test suite. Managed GitHub Python installation additionally requires `uv` and an available Python runtime, but tests must use controlled fixtures rather than install external repositories.

## Change expectations

- Keep changes focused and explain their purpose.
- Use strict TypeScript and small, composable modules.
- Keep discovery, verification, compatibility, and installation concerns separate.
- Add tests for significant functionality when implementation work is authorized.
- Preserve existing user configurations and never expose secrets in logs.
- Update documentation when behavior or interfaces change.
- Do not claim integrations or publishers are official without supporting evidence.
- Follow the [security model](docs/development/SECURITY_MODEL.md); treat repository contents and installation metadata as untrusted.

## Pull requests

Describe the change, relevant milestone, verification performed, and known limitations. CI runs linting, type checking, tests, and a build. Do not include credentials, personal configuration files, or generated `dist/` output.
