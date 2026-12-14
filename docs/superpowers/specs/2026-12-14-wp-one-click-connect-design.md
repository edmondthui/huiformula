# One-click WordPress connect (short design)

**Why.** Connecting WordPress currently takes four manual steps: create an Application Password in
WordPress, copy it, then type the address, username and password into HUI. Edmond wants one button.

**Approved approach (2026-12-14).**
- Use WordPress's built-in app authorization (core since 5.6, `wp-admin/authorize-application.php`).
  The owner presses Connect WordPress in HUI and clicks Approve in their own wp-admin. WordPress
  creates the Application Password and redirects back to HUI, which connects with it. No user is
  created and nothing is copied or typed except the site address.
- The plugin upload stays manual for now. In parallel, prepare the HUI Connector for the
  wordpress.org directory. Once it's listed, HUI can install and activate it in the same flow,
  through WP REST `POST /wp/v2/plugins`, which installs from wordpress.org only. That later step is
  the single exception to "HUI never touches plugins": it applies only to HUI's own plugin.
- **Approaches rejected:**
  - Plugin-first connect (upload, then press "Connect to HUI" inside WordPress) still needs the upload.
  - Auto-installing a zip from our own host isn't possible through WP REST.

**Design.**
- **Settings → Connection:** a site address field (prefilled) and a Connect WordPress button.
  - The old username and password form stays as a fallback under "Connect with an Application
    Password instead".
  - This covers sites where a security plugin turns off app authorization, and local
    `http` sites, where WordPress refuses a non-https callback.
- **Start (server action):**
  - Checks the owner and beta access.
  - Normalizes the address with the existing host rules.
  - Reads `/wp-json/` to find the authorization URL. It refuses with a clear message when
    WordPress reports Application Passwords are off. It falls back to the default path when the
    index can't be read.
  - Stores a state cookie, sealed with the existing secrets key and bound to the site, account,
    address and nonce. It is valid for 30 minutes and scoped to path `/api/wp`.
  - Then redirects to WordPress with `app_name=HUI`, a fixed `app_id`, and `success_url` and
    `reject_url` both set to `/api/wp/callback?state=<nonce>`.
- **Callback (`GET /api/wp/callback`):**
  - Checks the session, the state cookie (nonce, account, expiry), ownership and beta access.
  - Then it handles the reply:
    - `success=false` → `?wp=rejected`.
    - Otherwise it connects with the stored address, plus `user_login` and `password` from
      WordPress, through the existing `connectWordPress`. That function checks capabilities,
      encrypts the password and trims the auto switches.
    - A failure → `?wp=failed`, with the cleaned error in a short-lived cookie scoped to the
      Settings page.
  - It always clears the state cookie and sends `Cache-Control: no-store` and
    `Referrer-Policy: no-referrer`.
  - The password is never logged or returned. WordPress puts it in the callback query string;
    that's how core's flow works.

**Builder's calls:** the cookie names, the app_id UUID, the copy, and the error-cookie lifetime.
