# Android TV AFR releases

The AFR build uses `app.torsher.androidtv.afr`. It can coexist with the standard APK. No server address, profile or login information is bundled. A first installation requires pairing. Install updates over the existing app to retain its data.

## Build and publish

Run `./gradlew -PafrCode=1011001 testDebugUnitTest lintRelease assembleRelease` for an unsigned local build. Choose a fresh, higher code when deploying. The regular build omits the AFR updater and installer permission.

The Android TV AFR workflow tests pull requests without secrets. On main, Android source or workflow changes build a new APK. A separate job with no repository checkout uses the main-only GitHub environment `afr-production`. Its secrets are `AFR_KEYSTORE_BASE64` (PKCS12, alias afr) and `AFR_PASSWORD`. Keep the original key backed up privately. Review changes to all workflows before merging to main because jobs on that branch can reference this environment.

Each release has a unique tag `afr-<code>` and assets `Torsher-AFR.apk` and `SHA256SUMS`. The code is 1011010 plus the workflow run number. Preserve the workflow name and its sequence. Re-run via a new dispatch for a new code. The app checks public releases on startup and periodically while idle. It verifies size, SHA-256, package name, version and signing certificate before requesting installation. Android may require permission to install updates from this app and requires user confirmation.

## Restore a previous release

Open Actions → Android TV AFR → Run workflow on main. Set `restore_sha` to the full source commit from an earlier known-good AFR release. The workflow checks ancestry and rebuilds that code with a higher version number so package data stays in place. Verify the published APK and test pairing continuity and playback. The next main update must include a fix or revert of the faulty change. A release without the updater requires manual installation of the next APK. Do not uninstall to downgrade.

If the client cannot start, download the new rollback APK from Releases, verify its certificate against the existing installation, and install with `adb install -r Torsher-AFR.apk`. Keep private deployment details out of releases.
