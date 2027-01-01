# Install Mission Control

Open your Mission Control server over HTTPS or on localhost. On the sign-in page or under **Settings → General**, select **Install Mission Control**. If your browser does not offer a prompt, expand **How to install Mission Control** for browser instructions.

- On iPhone or iPad, open Safari, tap **Share → Add to Home Screen**, enable **Open as Web App** if offered and tap **Add**.
- On Android, look for **Install app** or **Add to Home Screen** in the browser menu.
- On desktop, look in the address bar or browser menu for an install option. Availability depends on your browser and device policy.

Launch opens the dashboard. Normal login rules still apply. Bookmarks such as `/tasks?view=board` retain their original route when opened online with a valid session. The installation controls disappear in standalone windows.

## Connectivity and updates

After the first successful worker activation, a failed navigation to a dashboard panel shows a generic offline page. **Try again** requests the same address. Login, setup, APIs, streams and writes use their usual network paths. Mission Control does not save private pages for offline use, queue changes, replay requests or request notification permissions. Save your edits before leaving a page. Worker updates wait until the old tabs and app windows close.

## Hosting

The stock server runs at the origin root. Use a dedicated origin. The manifest, worker and icons follow the Next.js base path when configured. A reverse proxy that strips an arbitrary prefix cannot make the rest of the dashboard subpath-aware. Keep the public manifest, worker and brand files reachable without sign-in, and avoid caching authenticated traffic at your proxy. An existing worker covering the app root is left in place.

Use the normal Docker image or `pnpm build` followed by `pnpm artifact:check` and `pnpm start:standalone`. The standalone artifact must include matching browser chunks and public files. To check a disposable local installation, run `pnpm exec playwright test tests/pwa.spec.ts` with the project's synthetic E2E configuration. The browser test emulates offline transitions and iOS guidance. Native installation still requires a device check.
