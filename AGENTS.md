# Working on the Telegram Business bridge

Read the deployment section when installing or verifying the gateway, initializing the VPS database, or changing the server configuration. Read the Dot instructions when changing MCP tools, inbox handling, or reply approval. [Deployment guide](README.md) · [Dot instructions](examples/dots-instructions.md)

## Validate changes

- Run `npm test` from the repository root for backend changes. Run `npm --prefix sites test` for gateway changes. Verify the gateway package with `npm --prefix sites run build` when changing its build.
- Use local fixtures for development checks. For an authorized live deployment, first check the private MCP tool catalog and bridge status. Get separate owner approval before changing reception or sending.
- Identify the owner with `/identity` on the private Site during setup. Switch the Site to forwarding once its VPS configuration and gateway key match.
- Preserve authenticated owner checks, HMAC verification, Telegram connection and chat binding, and reply revision checks when changing a request path. Use the installed backend's tool catalog as the contract for the Sites gateway and Dot.
- Keep runtime credentials, database files, raw inbox updates, private identifiers, and deployment-specific configuration out of commits and command output. Use synthetic inputs in tests and examples.
