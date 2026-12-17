import type { FC, PropsWithChildren } from "hono/jsx";

const css = `
:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#14171c;--muted:#5b6472;--card:#fff;--border:#d6dae1;--accent:#1f6feb;--accent-fg:#fff;--err-bg:#fdecec;--err:#a4161a;--note-bg:#eef4ff}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--fg:#e8eaef;--muted:#9aa3b2;--card:#171a21;--border:#2b303b;--accent:#4c8dff;--accent-fg:#0b0d12;--err-bg:#3a1416;--err:#ffb3b3;--note-bg:#16213a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:440px;margin:0 auto;padding:40px 16px}
h1{font-size:1.4rem;margin:0 0 4px}
p.sub{margin:0 0 24px;color:var(--muted)}
form{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:20px}
fieldset{border:0;padding:0;margin:0 0 20px}
legend{font-weight:600;margin-bottom:8px;padding:0}
label{display:block;font-weight:500;margin:12px 0 4px}
.hint{display:block;color:var(--muted);font-size:.875rem;margin-top:2px}
input[type=password],input[type=text]{width:100%;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
input:focus-visible,button:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.radios{display:flex;gap:16px}.radios label{display:flex;align-items:center;gap:6px;margin:0;font-weight:400}
button{width:100%;padding:12px;border:0;border-radius:8px;background:var(--accent);color:var(--accent-fg);font:inherit;font-weight:600;cursor:pointer;min-height:44px}
.error{background:var(--err-bg);color:var(--err);border-radius:8px;padding:10px 12px;margin-bottom:16px}
.note{background:var(--note-bg);border-radius:8px;padding:10px 12px;margin-bottom:16px;font-size:.925rem}
`;

const Layout: FC<PropsWithChildren<{ title: string }>> = ({ title, children }) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="robots" content="noindex" />
      <title>{title}</title>
      <style dangerouslySetInnerHTML={{ __html: css }} />
    </head>
    <body>
      <main>{children}</main>
    </body>
  </html>
);

export interface LoginProps {
  requestId: string;
  clientName: string;
  error?: string;
  current?: { env: "live" | "demo"; keyHint: string };
  env?: "live" | "demo";
}

export const LoginPage: FC<LoginProps> = ({ requestId, clientName, error, current, env }) => (
  <Layout title="Connect Trading 212">
    <h1>Connect Trading 212</h1>
    <p class="sub">
      <strong>{clientName}</strong> wants read-only access to your Trading 212 account.
    </p>
    <form method="post" action="/authorize/login">
      {error && (
        <div class="error" role="alert" id="form-error">
          {error}
        </div>
      )}
      <input type="hidden" name="request_id" value={requestId} />
      <fieldset>
        <legend>Owner check</legend>
        <label for="password">Admin password</label>
        <input
          id="password"
          name="password"
          type="password"
          autocomplete="current-password"
          required
          aria-describedby={error ? "form-error" : undefined}
        />
      </fieldset>
      <fieldset>
        <legend>Trading 212 API key</legend>
        {current && (
          <p class="note">
            Connected to the <strong>{current.env}</strong> account with key ending{" "}
            <code>{current.keyHint}</code>. Leave the key fields empty to keep it. Entering a new
            key signs out every other connected client.
          </p>
        )}
        <div class="radios" role="radiogroup" aria-label="Account">
          <label>
            <input
              type="radio"
              name="env"
              value="live"
              checked={(env ?? current?.env) === "live"}
            />{" "}
            Live
          </label>
          <label>
            <input
              type="radio"
              name="env"
              value="demo"
              checked={(env ?? current?.env ?? "demo") === "demo"}
            />{" "}
            Demo (practice)
          </label>
        </div>
        <label for="api_key">API key</label>
        <input
          id="api_key"
          name="api_key"
          type="text"
          autocomplete="off"
          spellcheck={false}
          required={!current}
        />
        <label for="api_secret">API secret</label>
        <input
          id="api_secret"
          name="api_secret"
          type="password"
          autocomplete="off"
          required={!current}
        />
        <span class="hint">
          Create a key in Trading 212 under Settings, API. Give it read permissions only.
        </span>
      </fieldset>
      <button type="submit">Allow read-only access</button>
    </form>
  </Layout>
);

export const MessagePage: FC<{ title: string; message: string }> = ({ title, message }) => (
  <Layout title={title}>
    <h1>{title}</h1>
    <p class="sub" role="alert">
      {message}
    </p>
  </Layout>
);
