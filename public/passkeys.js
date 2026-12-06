// Shared same-origin WebAuthn helper. No bundle or external browser dependency is needed.
(() => {
  function decode(value) {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  }
  function encode(value) {
    let binary = "";
    for (const byte of new Uint8Array(value)) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function publicKeyOptions(options) {
    const decoded = { ...options, challenge: decode(options.challenge) };
    if (options.user) decoded.user = { ...options.user, id: decode(options.user.id) };
    for (const field of ["allowCredentials", "excludeCredentials"]) {
      if (options[field]) decoded[field] = options[field].map((credential) => ({ ...credential, id: decode(credential.id) }));
    }
    return decoded;
  }
  function serialize(credential) {
    if (!credential) throw new Error("No passkey was selected. Please try again.");
    const response = { clientDataJSON: encode(credential.response.clientDataJSON) };
    for (const field of ["attestationObject", "authenticatorData", "signature"]) {
      if (credential.response[field]) response[field] = encode(credential.response[field]);
    }
    if ("userHandle" in credential.response) response.userHandle = credential.response.userHandle ? encode(credential.response.userHandle) : null;
    if (credential.response.getTransports) response.transports = credential.response.getTransports();
    return {
      id: credential.id, rawId: encode(credential.rawId), type: credential.type,
      authenticatorAttachment: credential.authenticatorAttachment || undefined,
      clientExtensionResults: credential.getClientExtensionResults(), response,
    };
  }
  function available() {
    return Boolean(window.isSecureContext && window.PublicKeyCredential && navigator.credentials);
  }
  // Chromium disables iCloud Keychain in macOS app windows. Keep the ceremony in
  // a regular tab, outside the installed Activity app's URL scope.
  function needsBrowserSignIn() {
    return /Macintosh/.test(navigator.userAgent || '') && /Chrome\//.test(navigator.userAgent || '')
      && Boolean(window.matchMedia?.('(display-mode: standalone)').matches);
  }
  function requireAvailable() {
    if (!available()) throw new Error("Passkeys need a supported browser and a secure HTTPS connection (or localhost).");
  }
  function errorMessage(error) {
    if (error?.name === "NotAllowedError" || error?.name === "AbortError") return "Passkey request cancelled or timed out. You can try again.";
    if (error?.name === "InvalidStateError") return "This passkey is already registered. Use another authenticator to add a spare.";
    if (error?.name === "SecurityError") return "This address cannot use the gateway's passkeys. Open the configured gateway URL over HTTPS.";
    return error?.message || "Passkey verification failed. Please try again.";
  }
  async function create(options) {
    requireAvailable();
    return serialize(await navigator.credentials.create({ publicKey: publicKeyOptions(options) }));
  }
  async function get(options) {
    requireAvailable();
    return serialize(await navigator.credentials.get({ publicKey: publicKeyOptions(options) }));
  }
  // The Activity passkeys page's requests. Each carries the page's own X-CG-Passkey token (rendered
  // only into that page) beside the session csrf. Adding or removing a passkey late in a session
  // first confirms one of the person's existing passkeys (step-up), then retries once.
  function manager({ base, csrf, passkey }) {
    async function request(path, body, method = "POST") {
      const response = await fetch(base + path, { method, credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-CG-Request": "1", "X-CG-CSRF": csrf, "X-CG-Passkey": passkey },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(data.error || "Activity is unavailable. Open a new Dashboard link from your chat with the agent."), { code: data.code || "" });
      return data;
    }
    async function confirmed(action) {
      try { return await action(); } catch (error) {
        if (error.code !== "passkey_step_up_required") throw error;
        const { options } = await request("/api/passkeys/step-up/options", {});
        await request("/api/passkeys/step-up/verify", { response: await get(options) });
        return action();
      }
    }
    return Object.freeze({
      async list() { return (await request("/api/passkeys", undefined, "GET")).passkeys; },
      add(name) {
        return confirmed(async () => {
          const { options } = await request("/api/passkeys/register/options", {});
          return (await request("/api/passkeys/register/verify", { response: await create(options), name })).passkeys;
        });
      },
      remove(id) { return confirmed(async () => (await request("/api/passkeys/" + encodeURIComponent(id), undefined, "DELETE")).passkeys); },
    });
  }
  window.ChannelGatePasskeys = Object.freeze({
    available, errorMessage, needsBrowserSignIn, manager, create, get,
  });
})();
