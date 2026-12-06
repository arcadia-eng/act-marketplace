# act-marketplace

## Repo boundaries
- `listings.json`: one listing per PR.
- `servers/act-mcp/`: separate PR; bump `servers/act-mcp/package.json` version, sync `listings.json`, and tag `act-mcp-vX.Y.Z`. Exposes 22 portable MCP tools (not Act's internal machine, fleet, workflow, or review tools).
- `plugins/act/`: published from Act's own source (`act X.Y.Z` / `vX.Y.Z`). Report plugin bugs as issues; do not hand-edit `plugins/act/` here unless maintaining the marketplace mirror.
- `connectors/<id>/`: no code; `auth.policy` names a built-in Act policy. Keep Gmail OAuth scopes (`openid`, `email`, `gmail.modify`) minimal.

## Checks before opening a PR
- `bun run validate && bun test && bun run typecheck && bun run check-repo`

## Secrets & Security
- Never commit tokens or paste `ACT_MCP_TOKEN`. Report vulnerabilities via GitHub Security tab, never public issues.
