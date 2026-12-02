# Telegram Business bridge for GPT Dots

Connect a Telegram Business bot to a private GPT Dot so the account owner can review incoming messages, draft replies, and approve individual sends. The bridge stores the bot token and inbox messages encrypted on the VPS. A private ChatGPT Sites app signs MCP requests to the VPS and supplies the tool catalog to the Dot.

## Components

| Path | Role |
| --- | --- |
| `vps/`, `lib/` | Telegram receiver and sender, encrypted SQLite storage, and MCP tools |
| `sites/` | Private ChatGPT Sites gateway with owner authentication and HMAC request signing |
| `deploy/` | VPS configuration, systemd unit, and Caddy examples |
| `examples/dots-instructions.md` | Instructions for the owner's Dot |

This release is for a fresh installation with a new SQLite database. To move an existing bridge, use a migration process built for the release that created its database.

## Deploy a fresh bridge

Use a Linux VPS with Node.js 24.22.2 or later, a DNS name with HTTPS, a ChatGPT account with private Sites and GPT Dots, and a Telegram bot connected to your Telegram Business account. Enable Business Mode for the bot, give it permission to reply in your intended chats, and leave its webhook unset for polling. [Telegram Business Bot API](https://core.telegram.org/bots/api#businessconnection)

### Deploy with Codex

Open this repository in Codex and give it the target Linux VPS SSH alias, the HTTPS hostname, and the intended private Site. Use the steps below to enter the Telegram token and the Sites signing key in their protected destinations.

> Deploy a fresh Telegram Business bridge using AGENTS.md and the manual installation steps in the README. Set up a dedicated service account, the encrypted SQLite database, and the private ChatGPT Sites gateway. Use my VPS SSH alias and HTTPS hostname. Ask me to enter the bot token and Sites signing key through their protected setup steps. Verify the MCP catalog and aggregate bridge status. Leave the receiver and sender paused until I authorize each one. Give me the private Site to connect to Dots and the example Dot instructions.

### Install manually

#### Identify the Sites owner

Register a private ChatGPT Site and use `sites/` as its source. Set the assigned `project_id` in `.openai/hosting.json` in the private Site checkout. For the first, identity-only publication use an empty `capabilities` array. Build and publish a private Worker version through the Sites workflow. The build produces `dist/server/index.js` and `dist/.openai/hosting.json`.

```sh
npm --prefix sites test
npm --prefix sites run build
```

In the private Site checkout, run `npm test` and `npm run build` from its root before packaging the Site version. Keep the Telegram token and SQLite database on the VPS.

Set `BRIDGE_OWNER_EMAIL` to the owner's ChatGPT sign-in email and set `TELEGRAM_GATEWAY_MODE=identify-owner`. Open `/identity` on the private Site in a browser signed in as that owner. Copy the returned `ownerId` into the VPS configuration. Forwarding stays paused while you identify the owner.

#### Set up the VPS

Place the checkout at `/opt/telegram-business-bridge` with read access for the dedicated service account. Run the following from the checkout on a fresh Linux host.

```sh
sudo useradd --system --user-group --home-dir /var/lib/telegram-business-bridge \
  --shell /usr/sbin/nologin telegram-bridge
sudo install -d -m 0700 -o telegram-bridge -g telegram-bridge \
  /etc/telegram-business-bridge /var/lib/telegram-business-bridge
sudo install -m 0600 -o telegram-bridge -g telegram-bridge \
  deploy/configuration.example.json /etc/telegram-business-bridge/configuration.json
```

Edit `/etc/telegram-business-bridge/configuration.json`. Use the `ownerId` returned by the Site, the same `ownerEmail`, and the exact private Site HTTPS origin as `origin`. Set `audience` to the public HTTPS origin of the VPS reverse proxy. Enter both origins without a trailing slash or path. Use the same endpoint path in `mcpPath` and in the reverse proxy.

Complete the `telegram` fields if you plan to send replies. Set `ownerUserId` to the Telegram Business owner's numeric user ID, `connectionId` to the ID issued by Telegram, and `replyChatIds` to the numeric chats in scope. If you need to collect these IDs, omit `telegram` for a read-only installation and inspect the relevant `business_connection` and `business_message` updates in the private Dot. Add the policy and restart the VPS service when you have the IDs.

Generate independent 32-byte keys. The VPS reads the storage key as unpadded base64url and the gateway key as raw bytes. The final file below is a protected copy of the gateway key in the format Sites accepts.

```sh
sudo -u telegram-bridge node --input-type=module <<'NODE'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'

const directory = '/etc/telegram-business-bridge'
const storage = randomBytes(32)
const gateway = randomBytes(32)
const options = { mode: 0o600, flag: 'wx' }

writeFileSync(`${directory}/storage.key`, storage.toString('base64url') + '\n', options)
writeFileSync(`${directory}/gateway.key`, gateway, options)
writeFileSync(`${directory}/gateway.key.base64url`, gateway.toString('base64url') + '\n', options)
NODE

sudo -u telegram-bridge sh -c \
  'umask 077; set -C; : > /etc/telegram-business-bridge/telegram-token'
sudoedit /etc/telegram-business-bridge/telegram-token
```

Enter the bot token as the file's only line. Leave `activated` set to `false` and initialize the new SQLite database as the service account.

```sh
sudo -u telegram-bridge node vps/init-state.mjs \
  /etc/telegram-business-bridge/configuration.json \
  /etc/telegram-business-bridge/telegram-token
```

After initialization, the token is encrypted in SQLite. Remove the temporary plaintext token file.

```sh
sudo -u telegram-bridge rm /etc/telegram-business-bridge/telegram-token
```

Set `activated` to `true` in the configuration. Start the service manually or install the example systemd unit. Both methods use the same service account and database.

```sh
sudo -u telegram-bridge node vps/bootstrap.mjs serve \
  /etc/telegram-business-bridge/configuration.json
```

For systemd, adjust the unit's Node executable and checkout paths for your host before installing it.

```sh
sudo install -m 0644 deploy/bridge.service.example \
  /etc/systemd/system/telegram-business-bridge.service
sudo systemctl daemon-reload
sudo systemctl enable --now telegram-business-bridge.service
```

Expose just the configured MCP path over HTTPS and keep the Node listener on loopback. For Caddy, adapt the sample host and path, add its block to your Caddyfile, validate the configuration, and reload Caddy. [Example Caddyfile](deploy/Caddyfile.example)

Use one receiver per bot. For a standalone receive cycle, stop the service and use `node vps/bootstrap.mjs receive-once /absolute/configuration.json` as the service account while reception is enabled.

#### Connect the private Site to the VPS

Remove `TELEGRAM_GATEWAY_MODE` from the Site and set the environment below. Transfer the gateway key's base64url value to the Sites secret through a protected channel and omit the final newline. Keep the token, keys, private configuration, and SQLite data outside version control.

| Variable | Value |
| --- | --- |
| `TELEGRAM_GATEWAY_OWNER_ID` | Same Site-scoped ID as VPS `ownerId` |
| `BRIDGE_OWNER_EMAIL` | Same ChatGPT account email as VPS `ownerEmail` |
| `TELEGRAM_GATEWAY_URL` | VPS `audience` plus `mcpPath`, for example `https://bridge.example.com/mcp` |
| `TELEGRAM_GATEWAY_KEY` | Contents of `gateway.key.base64url` |

Restore `"capabilities": ["mcp"]` in the private Site checkout, rebuild, and publish the private Site in forwarding mode. Sites fetches the current catalog from `/mcp`. Connect the plugin created by Sites to the intended Dot. List the installed tools and call `telegram_bridge_status` in the owner's private conversation. If the owner requests live identity verification, use `verify_bot_identity` and, once configured, `verify_telegram_business_connection` with `confirm: true`.

Remove the temporary `gateway.key.base64url` copy after installing the Sites secret. Keep the raw `gateway.key`, the storage key, and the SQLite database in the protected VPS storage.

Opt into reception and sending as separate actions. Use `control_telegram_receiver` and `control_telegram_sender` with `{"action":"resume","confirm":true}` for each action the owner authorizes. Enable the sender before a new message arrives in an allowed test chat. Earlier entries remain available to read. [Dot instructions](examples/dots-instructions.md)

## Check locally

Run the backend test suite from the repository root.

```sh
npm ci
npm test
```

On macOS, use a canonical temporary directory for the tests that check protected credential file paths.

```sh
TMPDIR=/private/tmp npm test
```

Run the gateway tests from the repository root.

```sh
npm --prefix sites test
```
