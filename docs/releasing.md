# Releasing

A release holds a disk image for Macs with Apple silicon, an installer for Windows, and the files that installed apps update from. An app for Intel Macs joins it when that build succeeds. GitHub builds it: the **Release** workflow. You can also build it on your own Mac.

Every push to `main` also runs the **Build** workflow, which tests the code and keeps unsigned apps for seven days.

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

4. **Secrets for the Release workflow.** In Keychain Access, export the "Developer ID Application" certificate with its private key as a `.p12` file. Then store these; `gh` asks for each value that is not read from a file:

   ```sh
   base64 -i <certificate.p12> | gh secret set APPLE_CERTIFICATE
   ```

   Only if you gave the file a password:

   ```sh
   gh secret set APPLE_CERTIFICATE_PASSWORD
   ```

   ```sh
   gh secret set APPLE_API_KEY_P8 < <AuthKey_ID.p8>
   ```

   ```sh
   gh secret set APPLE_API_KEY_ID
   ```

   ```sh
   gh secret set APPLE_API_ISSUER
   ```

   ```sh
   gh secret set UPDATER_KEY < ~/.tauri/meatfirewall.key
   ```

   Delete the `.p12` file afterwards. The workflow needs the App Store Connect key from step 2, not an Apple ID.

## Building on your own Mac, through GitHub

GitHub sometimes has no Mac free. If none has started after five minutes, the Release workflow ends that job and gives it to your own Mac, which builds, signs and tries the app. If your runner is off, the release waits until you start it, for up to a day. Your Mac needs Apple silicon, Bun 1.4.2, Rust, Xcode, and the certificate from step 1 in its keychain. The other keys still come from the secrets, and are deleted afterwards.

**The repository is public, so anyone can propose a workflow that asks for your Mac.** Three things keep them out. Keep all three:

- GitHub asks you before it runs anything from someone outside. Set this once, and read the changes in `.github` before you approve a run:

  ```sh
  gh api -X PUT repos/reyrodrigues/MeatFirewall/actions/permissions/fork-pr-contributor-approval -f approval_policy=all_external_contributors
  ```

- The runner takes one job, then removes itself (`--ephemeral`).
- You start it only for a release, before or while it runs. Do not install it as a service.

Once: follow GitHub's download steps under Settings > Actions > Runners > New self-hosted runner, for macOS and ARM64, in `~/actions-runner`. The workflow refuses any other folder, because its log is public and names the folder. Leave out GitHub's own `config.sh` step.

For each release, in that folder:

1. Sign the runner in:

   ```sh
   ./config.sh --unattended --ephemeral --no-default-labels --labels meatfirewall-release --replace --name my-mac --url https://github.com/reyrodrigues/MeatFirewall --token "$(gh api -X POST repos/reyrodrigues/MeatFirewall/actions/runners/registration-token -q .token)"
   ```

2. Start it, and keep the Mac awake. It ends by itself:

   ```sh
   caffeinate -i ./run.sh
   ```

3. In another window, start the release as usual. To use your Mac at once, without waiting for GitHub's:

   ```sh
   gh workflow run release.yml -f mac=mine
   ```

If macOS asks whether `codesign` may use your key, choose Always Allow.

## Every release

1. Set the version, commit it and push it to `main`:

   ```sh
   bun tools/release.ts version 0.2.0
   ```

   If the app looks different, take the pictures for the README, the manual and the website again. This saves them as PNG; they go into `docs/images`, `apps/docs/public/images` and `apps/web/public/images` as JPEG:

   ```sh
   (cd apps/desktop && PICTURES=/tmp/pictures bunx playwright test pictures)
   ```

2. Run the Release workflow. It builds, signs and notarizes, opens the result on a Mac and on Windows, and leaves a draft release:

   ```sh
   gh workflow run release.yml
   ```

   The app for Intel Macs is built at the same time, and nothing waits for it. When it is done, the workflow adds it to the release, also if that is published by then. If it fails, or GitHub has no Intel Mac free, the release has none. To give up on one that waits, cancel the run once the draft is there.

3. Install the app from the draft and try it. Then publish the draft on GitHub. Installed apps find it within six hours.

To build on your own Mac instead, take the Windows installer from a build of the same commit made with `--config src-tauri/release.conf.json` (the `windows` artifact of the Release workflow), then:

```sh
bun tools/release.ts --draft --windows <MeatFirewall_0.2.0_x64-setup.exe>
```

Without `--draft` the files only go to `dist-release/<version>`, and Windows can be left out.

## Windows

The installer is signed for the updater, but not with a certificate that Windows knows. SmartScreen therefore says "Windows protected your PC" until someone chooses More info > Run anyway. Azure Artifact Signing or a code signing certificate would remove that. It would have to run before `tools/release.ts` signs for the updater, because it changes the file.

## How updates work

- The app reads `latest.json` from the newest published release, ten seconds after it starts and every six hours. Settings > General turns this off, and has **Check now**.
- It downloads a newer version for its kind of computer and checks the signature and the version that was signed. **Restart to update** then appears in the title bar. Nothing is installed before someone presses it.
- Only builds made with `tools/release.ts` look for updates. An app opened from the disk image cannot replace itself, and says so.
- On Windows the installer closes the app, replaces it and opens it again.
