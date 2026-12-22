# Releasing

A release holds a disk image for Macs with Apple silicon, one for Intel Macs, and the files that installed apps update from. It is built and signed on your own Mac.

## Set up, once

1. **Certificate.** Your keychain needs a "Developer ID Application" certificate. Xcode makes one under Settings > Accounts > Manage Certificates. Check it:

   ```sh
   security find-identity -v -p codesigning
   ```

2. **Apple login for notarization.** Store it in your keychain under the name `meatfirewall`. Use one of these:

   - An App Store Connect key. Make it at appstoreconnect.apple.com under Users and Access > Integrations, with the Developer role. Apple lets you download the `.p8` file once.

     ```sh
     xcrun notarytool store-credentials meatfirewall --key <AuthKey_ID.p8> --key-id <key id> --issuer <issuer id>
     ```

   - Your Apple ID with an app-specific password from account.apple.com. This asks for both:

     ```sh
     xcrun notarytool store-credentials meatfirewall --team-id <team id>
     ```

3. **The key that signs updates.** This is not Apple's. Installed apps accept only updates signed with it.

   ```sh
   bun tools/release.ts key
   ```

   The private half goes to `~/.tauri/meatfirewall.key`. Keep a copy somewhere safe: without it, everyone has to download the next version by hand. Commit the change to `release.conf.json`, which holds the public half.

4. **Rust for the other kind of Mac.** With rustup:

   ```sh
   rustup target add x86_64-apple-darwin
   ```

   Without it, for example with Homebrew's Rust, this fetches the same official library. Repeat it after Rust is updated:

   ```sh
   bun tools/release.ts rust-target
   ```

## Every release

1. Set the version, commit it and push it to `main`:

   ```sh
   bun tools/release.ts version 0.2.0
   ```

2. Build both apps, have Apple notarize them, and put them in a draft release on GitHub:

   ```sh
   bun tools/release.ts --draft
   ```

3. Install the app from the draft and try it. Then publish the draft on GitHub. Installed apps find it within six hours.

Without `--draft` the files only go to `dist-release/<version>`.

## How updates work

- The app reads `latest.json` from the newest published release, ten seconds after it starts and every six hours. Settings > General turns this off, and has **Check now**.
- It downloads a newer version for its kind of Mac and checks the signature and the version that was signed. **Restart to update** then appears in the title bar. Nothing is installed before someone presses it.
- Only builds made with `tools/release.ts` look for updates. An app opened from the disk image cannot replace itself, and says so.
