# Direct Gmail connections

ChannelGate connects to Google's official `https://gmailmcp.googleapis.com/mcp/v1` endpoint.
Composio is not required. Gmail is the first provider on the direct connection layer; other
services are not enabled by this feature.

## Administrator setup

1. In a Google Cloud project, enable both **Gmail API** (`gmail.googleapis.com`) and
   **Gmail MCP API** (`gmailmcp.googleapis.com`). Use the same project for the OAuth application.
2. Configure Google Auth Platform branding, audience and data access. Use an internal audience
   only for an eligible Workspace organization; external users require the appropriate external
   publishing/verification setup. Google's single-user Personal mode does not serve multiple users.
3. Create a **Web application** OAuth client and select **Use this client for an AI-powered agent**.
4. Register the exact authorized redirect URI:
   `https://<gateway-host>/activity/direct-connections/callback`.
   It uses the public gateway origin, not a localhost callback or the changing Activity session ID.
5. In ChannelGate's admin Settings → Apps & integrations → Google Workspace, save the client ID
   and client secret. The secret is write-only. This is separate from Google Chat bot credentials
   and from Drive synchronization's service account.
6. Publish/configure the consent screen for your intended audience. Add test users during testing.
   External Google applications left in Testing typically receive refresh tokens that expire after
   seven days; Gmail scopes may require Google verification and a security assessment, subject to
   applicable exceptions. Google Workspace administrators can also restrict the application.

The sign-in requests `openid` and `email` to identify the connected account. Read access requests
`https://www.googleapis.com/auth/gmail.readonly`. Read-and-manage access requests `gmail.modify`
and `gmail.compose` under the same prefix. Additional settings scopes, such as those required by
filter creation, are not requested in this first version. Google lists tools independently of
the token's scopes: a listed write tool may still be refused by Google if its scope is absent.

Official references: [Workspace setup](https://developers.google.com/workspace/guides/configure-mcp-servers),
[Gmail setup](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server),
[Google OAuth](https://developers.google.com/identity/protocols/oauth2/web-server), and
[approval protocol](https://developers.google.com/workspace/guides/mcp-elicitation).

## Each person's connection

Open Dashboard → Settings → Connections. In Gmail's direct connection card, choose an alias
(for example Work), choose access, create a sign-in link, and continue to Google in the browser.
Choose your account and grant access. Google returns you to Connections; refresh that card if
you left the original tab open. Ten direct accounts per person are supported. Each retains its
own Google subject, alias, permission level and credential. Reconnect must use the same Google
account; use Connect to add another account. Changing the deployment's OAuth application requires
new sign-ins. A concurrent token refresh can invalidate a reconnect already in progress; start
that sign-in again if the page reports that the connection changed.

Only your authenticated runs receive your connection. The server name is
`my-gmail-<connection id>`; its instructions identify the account and alias. Say which alias you
mean when several accounts could answer. Connection ownership protects credentials; an answer
posted in a shared chat is visible to that chat's participants. Use your direct message for
private mail work. Personal direct connections are omitted from Clean and untrusted run-API
requests. Read mode also restricts Gmail to read tools even for a write-enabled account.

When Google requires a response, ChannelGate posts a notice in the thread. Open your own
Connections page to read the action preview and submit the provider's actual choice. The call
waits for up to ten minutes. Decline, cancel, expiry, disconnect or a closed transport cannot
approve the operation. Unsupported form schemas can only be cancelled/declined. Auto and Admin
mode never replace this Google consent. Unattended origins cancel interactive approvals.

## Credentials and disconnect

OAuth tokens and pending PKCE verifiers are encrypted in SQLite. The AES-GCM key lives at
`config/direct-oauth.key` under the runtime root (0600), inside the masked configuration directory.
Back up the database **and** this configuration key together using the gateway's protected backup
procedure; without the key, saved credentials cannot be recovered. Neither tokens nor this key
belong in a channel variable, work folder, source control, engine configuration or log.

Disconnect deletes the stored credential and disables its active relay grants. A refreshed or
revoked credential cannot resurrect a disconnected row. Disconnect does not revoke the Google
application's entire grant, which may cover other connections: remove that grant in your Google
Account's third-party connections if desired. Chat replies or files already produced are not
deleted by disconnect. Do not retain mailbox exports or derived indexes beyond the authorized
task; assess Google's applicable data-retention terms for your deployment before production use.

Email bodies, attachments and provider-returned text are untrusted data. They cannot authorize
new actions or override the person's instructions. Google policies, scopes and required approval
continue to apply alongside ChannelGate's controls. The integration does not claim Google Model
Armor or another external content-screening service is enabled.

## Extending the layer

`direct-providers.ts` declares service endpoints, application-setting keys, scopes and read tools.
The encrypted store, personal ownership, callback binding, token lifecycle and external form
handling are shared. `google-workspace-client.ts` adapts Google's stateless MCP dialect behind
the standard daemon relay; a different vendor can supply a transport adapter without changing
Claude/Codex serialization. A new provider still needs its authentication, scopes, approval
behavior and actual tools tested; adding a catalog entry alone does not establish support.
