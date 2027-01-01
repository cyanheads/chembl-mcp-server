# chembl-mcp-server - Directory Structure

Generated on: 2027-01-01 03:50:42

```text
chembl-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── chembl-guide/
│       ├── references/
│       │   └── sql-recipes.md
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── chembl-molecule.resource.ts
│   │   │       └── chembl-target.resource.ts
│   │   ├── tools/
│   │   │   └── definitions/
│   │   │       ├── chembl-dataframe-describe.tool.ts
│   │   │       ├── chembl-dataframe-drop.tool.ts
│   │   │       ├── chembl-dataframe-query.tool.ts
│   │   │       ├── chembl-get-assay.tool.ts
│   │   │       ├── chembl-get-bioactivities.tool.ts
│   │   │       ├── chembl-get-documents.tool.ts
│   │   │       ├── chembl-get-drug-info.tool.ts
│   │   │       ├── chembl-get-structural-alerts.tool.ts
│   │   │       ├── chembl-search-drugs.tool.ts
│   │   │       ├── chembl-search-metabolism.tool.ts
│   │   │       ├── chembl-search-molecules.tool.ts
│   │   │       └── chembl-search-targets.tool.ts
│   │   ├── count-noun.ts
│   │   ├── input-normalization.ts
│   │   └── markdown-text.ts
│   ├── services/
│   │   ├── chembl/
│   │   │   ├── chembl-service.ts
│   │   │   ├── drug-search.ts
│   │   │   ├── metabolism.ts
│   │   │   ├── molecule-identifiers.ts
│   │   │   ├── record-pages.ts
│   │   │   ├── search-text.ts
│   │   │   ├── smiles-bond-directions.ts
│   │   │   ├── structural-alerts.ts
│   │   │   └── types.ts
│   │   └── canvas-accessor.ts
│   └── index.ts
├── tests/
│   ├── mcp-server/
│   │   ├── input-normalization.test.ts
│   │   └── markdown-text.test.ts
│   ├── prompts/
│   ├── resources/
│   │   └── chembl-resources.test.ts
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   ├── chembl-coercion.test.ts
│   │   ├── chembl-service-fetch.test.ts
│   │   ├── chembl-service.test.ts
│   │   ├── drug-search.test.ts
│   │   └── search-text.test.ts
│   ├── tools/
│   │   ├── chembl-bioactivities-preview-limit.test.ts
│   │   ├── chembl-bioactivities-spill-cap.test.ts
│   │   ├── chembl-canvas-precision.test.ts
│   │   ├── chembl-dataframe-tools.test.ts
│   │   ├── chembl-drug-info-details.test.ts
│   │   ├── chembl-get-assay.tool.test.ts
│   │   ├── chembl-get-bioactivities.tool.test.ts
│   │   ├── chembl-get-documents.tool.test.ts
│   │   ├── chembl-get-drug-info.tool.test.ts
│   │   ├── chembl-get-structural-alerts.tool.test.ts
│   │   ├── chembl-input-gates.test.ts
│   │   ├── chembl-query-types.test.ts
│   │   ├── chembl-registration-gate.test.ts
│   │   ├── chembl-search-drugs.tool.test.ts
│   │   ├── chembl-search-metabolism.tool.test.ts
│   │   ├── chembl-search-molecules.tool.test.ts
│   │   ├── chembl-search-targets.tool.test.ts
│   │   └── chembl-wire-contract.test.ts
│   ├── _chembl-error-bodies.ts
│   ├── _commonmark.ts
│   ├── _fake-activity-upstream.ts
│   ├── _fake-canvas.ts
│   └── _fake-drug-family-upstream.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
